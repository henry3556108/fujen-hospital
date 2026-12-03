import { describe, expect, it } from 'vitest';
import { platformTokenSteps, serviceCallExample, tokenSteps } from '../../src/components/apiToken';

describe('外部工具取得 Token 的說明', () => {
  it('uses the device-code client, because production turns off password grants', () => {
    const text = tokenSteps('https://sso.example/realms/ai-platform/');
    expect(text).toContain('https://sso.example/realms/ai-platform/protocol/openid-connect/auth/device');
    expect(text).toContain('client_id=ai-platform-importer');
    expect(text).toContain('urn:ietf:params:oauth:grant-type:device_code');
    expect(text).not.toMatch(/grant_type=password|client_secret/);
  });

  it('呼叫說明預設用網頁申請的 API 存取權杖，不要求在主機上走 device-code', () => {
    const text = platformTokenSteps();
    expect(text).toContain('API 存取權杖');
    expect(text).toContain('服務呼叫');
    expect(text).toContain('export TOKEN=');
    expect(text).not.toMatch(/device|client_id/);
  });

  it('calls the published endpoint with the Bearer token', () => {
    const text = serviceCallExample('https://ai.example', '/api/llm-services/qa/invoke');
    expect(text).toContain('https://ai.example/api/llm-services/qa/invoke');
    expect(text).toContain('Authorization: Bearer $TOKEN');
  });
});
