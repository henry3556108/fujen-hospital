"""八-6：RAG 回答把「下午 14:00 至 16:30」改寫成「下午兩點到四點」的修正（PDF 斷行、數字照原文）。"""
from app.llm import documents
from app.llm.chat import GROUNDING, VERBATIM, build_messages, context_block
from app.llm.documents import extract_text, join_wrapped_lines

# 正式機 zz_vaccine.pdf 以 pypdf 擷取出的文字（行尾把句子硬切斷）
WRAPPED = ("ZZ 示範醫院 疫苗接種須知（測試文件，虛構內\n容）\n"
           "流感疫苗接種門診時間：每週一至週五 下午 14:00 至 16:30，地點在門診大樓一樓家醫科診\n間。\n"
           "接種後請在現場觀察 30 分鐘，無不適再離開；接種當天可以正常洗澡。\n"
           "發燒 38 度以上或正在急性疾病期間者，請延後接種。")
JOINED = ("ZZ 示範醫院 疫苗接種須知（測試文件，虛構內容）\n"
          "流感疫苗接種門診時間：每週一至週五 下午 14:00 至 16:30，地點在門診大樓一樓家醫科診間。\n"
          "接種後請在現場觀察 30 分鐘，無不適再離開；接種當天可以正常洗澡。\n"
          "發燒 38 度以上或正在急性疾病期間者，請延後接種。")


def test_wrapped_pdf_lines_are_joined_but_sentences_and_paragraphs_stay():
    assert join_wrapped_lines(WRAPPED) == JOINED
    assert join_wrapped_lines(JOINED) == JOINED                       # 可重複套用
    # 句號、右括號結尾的行、空行（段落）、英數字行都不接
    kept = "第一段結束。\n第二段\n\n第三段）\n第四段\nABC\n第五段"
    assert join_wrapped_lines(kept) == "第一段結束。\n第二段\n\n第三段）\n第四段\nABC\n第五段"
    assert join_wrapped_lines("地點在家醫科診\n間") == "地點在家醫科診間"
    assert join_wrapped_lines("請攜帶健保卡、\n身分證") == "請攜帶健保卡、身分證"


def test_only_pdf_extraction_joins_lines(monkeypatch):
    monkeypatch.setitem(documents._PARSERS, "pdf", lambda data: WRAPPED)
    assert extract_text("zz_vaccine.pdf", b"%PDF-1.4") == ("pdf", JOINED)
    # TXT 的換行是作者自己打的（條列），不動
    fmt, text = extract_text("rules.txt", "一、探病時間\n二、加護病房".encode())
    assert (fmt, text) == ("txt", "一、探病時間\n二、加護病房")


def test_old_pdf_chunks_are_joined_when_sent_to_the_model():
    """修正前建立的知識庫，切片仍是斷行的文字；送給模型時一樣接回，其他格式原樣送。"""
    block = context_block([{"filename": "zz_vaccine.pdf", "content": WRAPPED},
                           {"filename": "rules.txt", "content": "一、甲\n二、乙"}])
    assert "家醫科診間。" in block and "虛構內容）" in block
    assert "[2]（rules.txt）一、甲\n二、乙" in block


def test_verbatim_rule_comes_after_the_context():
    """數字照原文的提醒放在資料後面（放前面時第 1 題 10 次只答對 0～3 次）。"""
    messages = build_messages(system_prompt="你是服務台人員", history=[], user_message="門診是什麼時間？",
                              sources=[{"filename": "zz_vaccine.pdf", "content": WRAPPED}])
    system = messages[0]["content"]
    assert system.index("你是服務台人員") < system.index(GROUNDING) < system.index("Context:") < system.index(VERBATIM)
    assert system.endswith(VERBATIM)
    assert "14:00 至 16:30" in system
    # Free Chat 不加資料規則
    free = build_messages(system_prompt="", sources=None, history=[], user_message="hi")
    assert free == [{"role": "user", "content": "hi"}]
