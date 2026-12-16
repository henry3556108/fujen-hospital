"""GPU 容量：實體卡 → 區塊 → 兩個池的上限（docs/specs/gpu-ticket-vram.md 第 2 節）。

純計算，不碰資料庫與叢集。驗收模式（1 張卡切 3 塊）與正式三卡用同一套：平台只認「區塊」。
- 每張卡：任務空間 = (總量 − 驅動保留) × (1 − 緩衝比例)
- 區塊：所在卡＋池＋大小（MiB；None＝這張卡剩下的全部，每張卡最多一個）
- 常駐服務（Ollama、MONAI Label）固定在號碼最小的共享區塊，只從那一塊扣
- 獨佔池：一個任務最多申請「獨佔區塊數」塊，每塊 VRAM 不能超過最小的獨佔區塊
- 共享池：一個任務只放在一個區塊，VRAM 不能超過最大的共享區塊任務上限
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field

EXCLUSIVE = "gpu-exclusive"
SHARED = "gpu-shared"
POOLS = (EXCLUSIVE, SHARED)

DEFAULT_DRIVER_RESERVE_MIB = 512
DEFAULT_SAFETY_MARGIN_PCT = 5
DEFAULT_RESIDENT_RESERVE = {"ollama": 16384, "monai-label": 8192}
# 安裝包可依部署覆寫預設值（只影響第一次建立的設定；已存的設定以管理後台為準），JSON，例如 {"ollama": 8192, "monai-label": 12288}
if os.environ.get("PLATFORM_RESIDENT_RESERVE_DEFAULT"):
    DEFAULT_RESIDENT_RESERVE = {str(k): int(v) for k, v in json.loads(os.environ["PLATFORM_RESIDENT_RESERVE_DEFAULT"]).items()}
DEFAULT_MAX_CONCURRENT_SHARED = 4
DEFAULT_JOB_TIMEOUT_MINUTES = 60
# 驗收模式每個獨佔區塊的預設大小（階段 0 實測：所有平台範本在 512×512、batch 16 以內用得下，見規格 6.3）
DEFAULT_ACCEPTANCE_BLOCK_MIB = 24576


class CapacityError(ValueError):
    """區塊設定不合法。errors 是給使用者看的中文說明，一項一句。"""

    def __init__(self, errors: list[str]):
        super().__init__("；".join(errors))
        self.errors = list(errors)


@dataclass(frozen=True)
class Card:
    index: int          # 0 起算，與 nvidia-smi 編號一致
    uuid: str           # GPU-xxxxxxxx；容器以 NVIDIA_VISIBLE_DEVICES 指定
    total_mib: int
    node: str           # 所在節點


@dataclass(frozen=True)
class BlockDef:
    """設定裡的一個區塊（存在 gpu_capacity_settings.blocks）。"""
    id: str             # b1、b2…；畫面顯示「區塊 1」
    card: int           # 卡片編號
    pool: str           # EXCLUSIVE | SHARED
    size_mib: int | None = None   # None＝這張卡剩下的全部

    def to_dict(self) -> dict:
        return {"id": self.id, "card": self.card, "pool": self.pool, "size_mib": self.size_mib}

    @classmethod
    def from_dict(cls, d: dict) -> "BlockDef":
        size = d.get("size_mib")
        return cls(id=str(d["id"]), card=int(d["card"]), pool=str(d["pool"]),
                   size_mib=None if size in (None, "") else int(size))


@dataclass(frozen=True)
class CapacitySettings:
    driver_reserve_mib: int = DEFAULT_DRIVER_RESERVE_MIB
    safety_margin_pct: float = DEFAULT_SAFETY_MARGIN_PCT
    resident_reserve: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_RESIDENT_RESERVE))
    blocks: tuple[BlockDef, ...] = ()
    max_concurrent_shared: int = DEFAULT_MAX_CONCURRENT_SHARED
    job_timeout_minutes: int = DEFAULT_JOB_TIMEOUT_MINUTES

    @property
    def resident_total(self) -> int:
        return sum(int(v) for v in self.resident_reserve.values())


@dataclass(frozen=True)
class Block:
    """算好的區塊。task_limit_mib：任務能用的上限（共享區塊已扣常駐）。"""
    id: str
    number: int         # 1 起算，畫面用
    card: Card
    pool: str
    size_mib: int
    resident_mib: int   # 這個區塊扣掉的常駐保留（只有號碼最小的共享區塊不是 0）
    task_limit_mib: int


@dataclass(frozen=True)
class CardSpace:
    card: Card
    allocatable_mib: int    # 總量 − 驅動保留
    margin_mib: int         # 安全緩衝
    task_space_mib: int     # 可切給區塊的空間
    assigned_mib: int       # 已切給區塊的總和


@dataclass(frozen=True)
class Layout:
    cards: tuple[CardSpace, ...]
    blocks: tuple[Block, ...]
    settings: CapacitySettings

    @property
    def exclusive(self) -> tuple[Block, ...]:
        return tuple(b for b in self.blocks if b.pool == EXCLUSIVE)

    @property
    def shared(self) -> tuple[Block, ...]:
        return tuple(b for b in self.blocks if b.pool == SHARED)

    @property
    def exclusive_count(self) -> int:
        return len(self.exclusive)

    @property
    def exclusive_max_vram_mib(self) -> int:
        """獨佔池每塊可申請的 VRAM 上限＝最小的獨佔區塊（多塊任務每塊都要放得下）。"""
        return min((b.task_limit_mib for b in self.exclusive), default=0)

    @property
    def shared_max_vram_mib(self) -> int:
        """共享池單一任務上限＝最大的共享區塊任務上限（任務不跨卡）。"""
        return max((b.task_limit_mib for b in self.shared), default=0)

    @property
    def shared_total_mib(self) -> int:
        return sum(max(0, b.task_limit_mib) for b in self.shared)

    @property
    def resident_block(self) -> Block | None:
        return self.shared[0] if self.shared else None

    def block(self, block_id: str) -> Block | None:
        return next((b for b in self.blocks if b.id == block_id), None)

    def card_of(self, index: int) -> Card | None:
        return next((c.card for c in self.cards if c.card.index == index), None)

    def to_dict(self) -> dict:
        return {
            "cards": [{"index": c.card.index, "uuid": c.card.uuid, "node": c.card.node, "total_mib": c.card.total_mib,
                       "allocatable_mib": c.allocatable_mib, "margin_mib": c.margin_mib,
                       "task_space_mib": c.task_space_mib, "assigned_mib": c.assigned_mib} for c in self.cards],
            "blocks": [{"id": b.id, "number": b.number, "card": b.card.index, "pool": b.pool, "size_mib": b.size_mib,
                        "resident_mib": b.resident_mib, "task_limit_mib": b.task_limit_mib} for b in self.blocks],
            "exclusive": {"blocks": self.exclusive_count, "max_vram_mib": self.exclusive_max_vram_mib},
            "shared": {"blocks": len(self.shared), "max_vram_mib": self.shared_max_vram_mib,
                       "total_mib": self.shared_total_mib, "resident_mib": self.settings.resident_total,
                       "resident_block": self.resident_block.id if self.resident_block else None,
                       "max_concurrent": self.settings.max_concurrent_shared},
        }


def card_space(card: Card, s: CapacitySettings) -> tuple[int, int, int]:
    """(可分配, 安全緩衝, 任務空間)，MiB 取整數。"""
    allocatable = max(0, card.total_mib - s.driver_reserve_mib)
    margin = int(allocatable * float(s.safety_margin_pct) / 100 + 0.5)
    return allocatable, margin, allocatable - margin


def default_blocks(cards: list[Card] | tuple[Card, ...]) -> tuple[BlockDef, ...]:
    """沒有設定時的預設：1 張卡＝驗收模式（獨佔 24 GB × 2＋共享其餘）；多張卡＝GPU 0 共享、其餘每張獨佔整張。"""
    ordered = sorted(cards, key=lambda c: c.index)
    if not ordered:
        return ()
    if len(ordered) == 1:
        i = ordered[0].index
        return (BlockDef("b1", i, EXCLUSIVE, DEFAULT_ACCEPTANCE_BLOCK_MIB),
                BlockDef("b2", i, EXCLUSIVE, DEFAULT_ACCEPTANCE_BLOCK_MIB),
                BlockDef("b3", i, SHARED, None))
    out = [BlockDef("b1", ordered[0].index, SHARED, None)]
    for n, c in enumerate(ordered[1:], start=2):
        out.append(BlockDef(f"b{n}", c.index, EXCLUSIVE, None))
    return tuple(out)


def compute(cards: list[Card] | tuple[Card, ...], s: CapacitySettings) -> Layout:
    """依設定算出每個區塊的大小與任務上限。不合法時丟 CapacityError（列出全部問題）。"""
    errors: list[str] = []
    by_index = {c.index: c for c in cards}
    defs = s.blocks or default_blocks(cards)
    if s.driver_reserve_mib < 0:
        errors.append("驅動保留不能是負數")
    if not 0 <= float(s.safety_margin_pct) < 50:
        errors.append("安全緩衝比例要在 0～49% 之間")
    if s.max_concurrent_shared < 1:
        errors.append("共享池同時執行數上限至少 1")
    if any(int(v) < 0 for v in s.resident_reserve.values()):
        errors.append("常駐服務保留不能是負數")
    ids = [d.id for d in defs]
    if len(set(ids)) != len(ids):
        errors.append("區塊代號重複")
    for d in defs:
        if d.pool not in POOLS:
            errors.append(f"區塊 {d.id} 的池「{d.pool}」不存在，只能是獨佔池或共享池")
        if d.card not in by_index:
            errors.append(f"區塊 {d.id} 指定的 GPU {d.card} 不存在（目前有 {', '.join(str(i) for i in sorted(by_index)) or '0 張卡'}）")
        if d.size_mib is not None and d.size_mib <= 0:
            errors.append(f"區塊 {d.id} 的大小要大於 0")

    spaces: dict[int, tuple[int, int, int]] = {i: card_space(c, s) for i, c in by_index.items()}
    sizes: dict[str, int] = {}
    for index, card in sorted(by_index.items()):
        on_card = [d for d in defs if d.card == index]
        fixed = sum(d.size_mib for d in on_card if d.size_mib)
        rest = [d for d in on_card if d.size_mib is None]
        task_space = spaces[index][2]
        if len(rest) > 1:
            errors.append(f"GPU {index} 有 {len(rest)} 個區塊設成「其餘全部」，每張卡最多一個")
        if fixed > task_space:
            errors.append(f"GPU {index} 的區塊合計 {fixed:,} MiB，超過這張卡的任務空間 {task_space:,} MiB")
        for d in on_card:
            sizes[d.id] = d.size_mib if d.size_mib else max(0, task_space - fixed)
        if rest and task_space - fixed <= 0:
            errors.append(f"GPU {index} 已經沒有剩餘空間給區塊 {rest[0].id}")

    ordered = sorted((d for d in defs if d.card in by_index and d.pool in POOLS),
                     key=lambda d: (d.card, ids.index(d.id)))
    resident_id = next((d.id for d in ordered if d.pool == SHARED), None)
    if s.resident_total and resident_id is None:
        errors.append("有常駐服務保留，但沒有任何共享區塊可以放")
    blocks: list[Block] = []
    for n, d in enumerate(ordered, start=1):
        resident = s.resident_total if d.id == resident_id else 0
        limit = sizes.get(d.id, 0) - resident
        if d.id == resident_id and limit <= 0:
            errors.append(f"共享區塊 {d.id} 大小 {sizes.get(d.id, 0):,} MiB，不夠放常駐服務 {resident:,} MiB")
        blocks.append(Block(id=d.id, number=n, card=by_index[d.card], pool=d.pool, size_mib=sizes.get(d.id, 0),
                            resident_mib=resident, task_limit_mib=max(0, limit)))
    if errors:
        raise CapacityError(errors)
    card_spaces = tuple(CardSpace(card=c, allocatable_mib=spaces[i][0], margin_mib=spaces[i][1],
                                  task_space_mib=spaces[i][2],
                                  assigned_mib=sum(b.size_mib for b in blocks if b.card.index == i))
                        for i, c in sorted(by_index.items()))
    return Layout(cards=card_spaces, blocks=tuple(blocks), settings=s)


def cards_from_env(env=os.environ) -> list[Card]:
    """GPU_CARDS＝「編號:UUID:總量MiB@節點」以逗號分隔，例：0:GPU-1fbbcd09-…:97887@maies。
    這是部署事實（甲方的硬體），不在網頁上改；沒設時由後端回報（假 GPU、測試）。"""
    raw = env.get("GPU_CARDS", "").strip()
    out = []
    for item in (x.strip() for x in raw.split(",") if x.strip()):
        spec, _, node = item.partition("@")
        index, uuid, total = spec.split(":")
        out.append(Card(index=int(index), uuid=uuid, total_mib=int(total), node=node or ""))
    return out
