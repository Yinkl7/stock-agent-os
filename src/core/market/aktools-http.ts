import { z } from 'zod';
import { AkError, type RawRow } from './types.js';
export { AkError, type RawRow } from './types.js';

const endpoints = z.enum([
  'stock_zh_a_hist_tx', 'stock_zh_a_spot_tx',
  'stock_profile_cninfo', 'stock_board_industry_info_ths', 'stock_board_concept_info_ths',
  'stock_sector_spot', 'stock_sector_detail',
  'stock_zh_a_hist_em', 'stock_info_a_code_name', 'stock_individual_info_em',
  'stock_fund_flow_individual_hist_em', 'stock_fund_flow_individual_ths', 'stock_individual_notice_report',
  'stock_board_industry_spot_em', 'stock_board_industry_name_em', 'stock_board_industry_cons_em',
  'stock_board_concept_spot_em', 'stock_board_concept_name_em', 'stock_board_concept_cons_em',
  'stock_balance_sheet_by_report_em', 'stock_profit_sheet_by_report_em',
  'stock_cash_flow_sheet_by_report_em', 'stock_financial_analysis_indicator_em',
  'stock_zygc_em', 'stock_zyjs_ths', 'stock_main_stock_holder', 'stock_gdfx_top_10_em',
  'stock_value_em', 'stock_fhps_detail_em', 'stock_zh_a_gdhs_detail_em', 'stock_research_report_em',
  'stock_zh_index_spot_sina', 'stock_zh_index_daily_tx', 'stock_zh_index_daily_em',
  'calendar_trade_date_hist_sina', 'tool_trade_date_hist_sina',
  'index_us_daily_sina', 'index_us_sox_em', 'stock_us_hist_sina',
]);
type Endpoint = z.infer<typeof endpoints>;

const detail = z.object({
  name: z.string(),
  rate_limit: z.string().nullish(),
  params: z.array(z.object({ name: z.string(), required: z.boolean() })),
});

// 每个批次只复用接口定义，数据缓存由 AKTools 负责。
export class AkHttp {
  private readonly catalog = new Map<Endpoint, z.infer<typeof detail>>();
  private readonly catalogInFlight = new Map<Endpoint, Promise<z.infer<typeof detail>>>();
  private readonly base: string;

  constructor(port: number, private readonly timeoutMs: number, private readonly signal?: AbortSignal,
    private readonly cooldown: Map<string, number> = new Map()) {
    z.int().min(1).max(65535).parse(port);
    z.int().min(1).max(600000).parse(timeoutMs);
    this.base = 'http://127.0.0.1:' + port + '/api/';
  }

  private async get(path: string, timeoutMs = this.timeoutMs): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    try {
      const response = await fetch(this.base + path, { signal, redirect: 'manual' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AkError('http', response.status);
      }
      return await response.json();
    } catch (error) {
      this.signal?.throwIfAborted();
      if (error instanceof AkError) throw error;
      if (timeout.aborted) throw new AkError('timeout');
      throw new AkError(error instanceof SyntaxError ? 'invalid_json' : 'network');
    }
  }

  private async loadInterface(name: Endpoint, timeoutMs = this.timeoutMs): Promise<z.infer<typeof detail>> {
    const cached = this.catalog.get(name);
    if (cached) return cached;
    const existing = this.catalogInFlight.get(name);
    if (existing) return existing;

    const promise = (async () => {
      const parsed = detail.safeParse(await this.get('interfaces/' + name, timeoutMs));
      if (!parsed.success || parsed.data.name !== name) throw new AkError('contract');
      this.catalog.set(name, parsed.data);
      return parsed.data;
    })().finally(() => {
      if (this.catalogInFlight.get(name) === promise) {
        this.catalogInFlight.delete(name);
      }
    });
    promise.catch(() => {});
    this.catalogInFlight.set(name, promise);
    return promise;
  }

  async probeInterface(name: Endpoint, probeTimeoutMs = 2_000): Promise<void> {
    endpoints.parse(name);
    await this.loadInterface(name, probeTimeoutMs);
  }

  async read(name: Endpoint, params: Record<string, string> = {}, onRequest?: () => void): Promise<RawRow[]> {
    endpoints.parse(name);
    const info = await this.loadInterface(name);
    const allowed = new Set(info.params.map(p => p.name));
    if (Object.keys(params).some(key => key.startsWith('_') || !allowed.has(key)) ||
        info.params.some(p => p.required && !Object.hasOwn(params, p.name))) throw new AkError('contract');
    const query = new URLSearchParams(params).toString();
    // AKTools 标记的东方财富行情接口共用限流，财务和公告接口不受影响。
    const group = info.rate_limit === 'eastmoney_push2' ? this.base + info.rate_limit : undefined;
    if (group && Date.now() < (this.cooldown.get(group) ?? 0)) throw new AkError('http', 429);
    onRequest?.();
    const rows = await this.get('public/' + name + (query ? '?' + query : '')).catch(error => {
      if (group && error instanceof AkError && error.httpStatus === 429) {
        this.cooldown.set(group, Date.now() + 300_000);
      }
      throw error;
    });
    if (!Array.isArray(rows) || rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) {
      throw new AkError('contract');
    }
    return rows;
  }
}
