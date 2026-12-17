import { expect, test } from '@playwright/test';
import { MANUAL, head, sh, term } from './acc-common-CR3';
import { startScenario } from './kit';
import { before } from './acc-common-CR6';

// 招標十一-11：FHIR 服務容器化部署與水平擴充設定（給資訊人員的唯讀 kubectl 指令，在平台主機終端機執行）。
// 不執行壓力測試、不觸發擴充（須經院方同意）。
test('P11-11 容器化部署與水平擴充設定', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P11-11', title: 'FHIR 服務的容器化部署與水平擴充', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, { user: 'admin01', admin: true, prep: ['本節是給資訊人員的唯讀指令：以系統管理帳號登入平台主機 MAIES（192.168.1.97）的終端機執行（需要 kubectl 的讀取權限），不必登入網頁。指令全文見本節最後「給資訊人員：指令」。', '只查詢、不變更；實際觸發水平擴充需以壓力測試對正式環境送出大量請求，經院方同意後於約定時段執行。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '以下都是給資訊人員的唯讀指令：以系統管理帳號登入平台主機 MAIES（192.168.1.97）的終端機執行，只查詢、不變更。');
  const c1 = "kubectl -n ai-platform get deploy -o custom-columns='NAME:.metadata.name,READY:.status.readyReplicas,DESIRED:.spec.replicas,IMAGE:.spec.template.spec.containers[0].image'";
  const c1b = 'kubectl -n ai-platform get statefulset';
  const c2 = 'kubectl -n ai-platform get hpa';
  const o1 = sh(c1).replace(/192\.168\.1\.\d+/g, '192.168.1.97');
  const o1b = sh(c1b);
  const o2 = sh(c2);
  expect(o2).toContain('hapi');
  await term(s, '查看平台的容器部署（Deployment、StatefulSet）與 HPA', [{ cmd: c1, out: o1 }, { cmd: c1b, out: o1b }, { cmd: c2, out: o2 }], {
    back: '/admin',
    detail: 'FHIR Server（hapi）、轉換排程（fhir-worker）、平台 API（api）、API Gateway（apisix）、網頁（web）與影像檢視器（ohif）各有一個 HPA：最少 1 個副本（Pod）、最多 3 個副本，CPU 使用率超過 70% 時增加副本。hapi-ingest 是平台內部大批寫入（例如十一-3 的 1,200 筆轉換）專用的 FHIR 寫入服務，固定 1 個副本、沒有 HPA；外部系統經 API Gateway 存取的是 hapi。',
  });
  const c3 = 'kubectl -n ai-platform describe hpa hapi';
  const o3 = sh(c3);
  const keep = o3.split('\n').filter((l) => /^(Name:|Reference:|Metrics:|  resource cpu|Min replicas|Max replicas|Behavior:|  Scale|    Stabilization|    Select|    Policies|      - Type|Deployment pods|Conditions:|  Type|  ----|  AbleToScale|  ScalingActive|  ScalingLimited)/.test(l)).join('\n');
  await term(s, 'hapi 的擴充規則與目前狀態', [{ cmd: `${c3}    # 只列重點欄位`, out: keep }], { back: '/admin' });
  const c4 = 'kubectl get apiservice v1beta1.metrics.k8s.io';
  const c5 = 'kubectl -n ai-platform top pods';
  const c6 = 'kubectl -n ai-platform get svc hapi -o wide';
  await term(s, 'HPA 的 CPU 指標來源與 hapi 的 headless Service', [{ cmd: c4, out: sh(c4) }, { cmd: c5, out: head(sh(c5), 25) }, { cmd: c6, out: sh(c6) }], {
    back: '/admin',
    detail: 'metrics-server 可用（AVAILABLE True），HPA 才取得 CPU 使用率；hapi 以 headless Service（CLUSTER-IP None）提供服務，副本增加後由 API Gateway 以 DNS 服務發現把請求分給每一個副本。',
  });
  await s.finish();
});
