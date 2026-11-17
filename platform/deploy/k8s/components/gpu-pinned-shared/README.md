# 共享池固定在指定 GPU（單節點多張卡）

平台原本的設計是「獨占池整張卡（一件工作一張卡，TC-C01）＋共享池一張卡切時間片」，分在不同節點。
只有一台機器、多張卡時，NVIDIA device plugin（v0.18）的 time-slicing 會套到**所有**卡，
`rename`、`devices`、自訂資源名稱都不支援（plugin 啟動時記錄 `not yet supported … Ignoring`），
所以改用這個元件：

| 卡 | 誰管 | 資源 | 給誰 |
|---|---|---|---|
| 共享卡（例：GPU 0） | 平台 API 以 node status patch 宣告 | `platform/gpu-shared` × 時間片份數 | Ollama、MONAI Label、共享池的訓練與推論 |
| 其餘的卡（例：GPU 1、2） | NVIDIA device plugin（不切份） | `nvidia.com/gpu` 整張 | 獨占池（影像訓練、LLM serving） |

共享池的容器以 `NVIDIA_VISIBLE_DEVICES=<共享卡 UUID>` 指到共享卡（需要 containerd 預設 runtime 為 nvidia，
且 `nvidia-container-runtime` 的 `accept-nvidia-visible-devices-envvar-when-unprivileged` 為預設的 true）。

## 叢集端設定（一次）

```bash
nvidia-smi -L                                   # 取得各卡 UUID
# 1. device plugin 只看得到獨占的卡、不切份
kubectl -n kube-system patch configmap nvdp-config --type merge -p '{"data":{"config.yaml":"version: v1\n"}}'
kubectl -n kube-system set env ds/nvidia-device-plugin-daemonset NVIDIA_VISIBLE_DEVICES=<獨占卡 UUID,逗號分隔>
# 2. 節點：實體卡數、共享份數與註記（之後由平台的共享排程設定維護；kubelet 清掉自訂資源時平台會依註記補回）
kubectl label node <節點> platform/gpu-physical=<總卡數> --overwrite
kubectl annotate node <節點> platform/time-slice-replicas=4 --overwrite
kubectl patch node <節點> --subresource=status --type merge -p '{"status":{"capacity":{"platform/gpu-shared":"4"}}}'
# 3. Kueue：gpu-exclusive 的 nvidia.com/gpu＝獨占卡數；gpu-shared 改管 platform/gpu-shared（份數－常駐服務數）
```

## overlay

```yaml
components:
  - ../../components/gpu-pinned-shared
configMapGenerator:
  - name: gpu-pinned-shared
    options: {disableNameSuffixHash: true}
    literals:
      - GPU_SHARED_DEVICES=<共享卡 UUID>
      - GPU_SHARED_RESOURCE=platform/gpu-shared
```

改 UUID 後重啟 api、ollama、monai-label。退回：拿掉元件與 ConfigMap、恢復 device plugin 的
`NVIDIA_VISIBLE_DEVICES=all` 與 time-slicing 設定、Kueue 恢復 `nvidia.com/gpu`。
