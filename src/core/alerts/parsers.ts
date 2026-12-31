import { roundAlertPrice, type AlertRulesPatch } from './store.js';

export type AlertFrequencyParseResult =
  | { kind: 'empty' }
  | { kind: 'toggle'; enable: boolean }
  | { kind: 'set'; intervalMinutes: number; explicitTarget?: 'dm' | 'group' }
  | { kind: 'invalid'; message: string };

export type AlertSettingsParseResult =
  | { kind: 'empty' }
  | { kind: 'reset' }
  | { kind: 'update'; patch: AlertRulesPatch; changes: string[]; frequencyArgs?: string }
  | { kind: 'invalid'; message: string };

export type AlertPriceParseResult =
  | { kind: 'list_all' }
  | { kind: 'query'; target: string }
  | { kind: 'clear'; target: string }
  | { kind: 'update'; target: string; patch: { high?: number | null; low?: number | null } }
  | { kind: 'invalid'; message: string };

function parsePercentToken(raw: string, sign: 'positive' | 'negative'): number | undefined {
  const cleaned = raw.replace(/%$/u, '').trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return undefined;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num === 0) return undefined;
  const abs = Math.abs(num);
  if (abs < 0.5 || abs > 30) return undefined;
  return sign === 'positive' ? abs : -abs;
}

function parsePriceInput(raw: string): number | 'clear' | undefined {
  if (/^(?:清空|清除|无|取消)$/u.test(raw)) return 'clear';
  const cleaned = raw.replace(/^[¥￥]+|元$/gu, '').replaceAll(',', '').trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0 || value > 100_000) return undefined;
  return roundAlertPrice(value);
}

export function parseAlertFrequencyArgs(rawArgs: string): AlertFrequencyParseResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'empty' };

  if (/^(?:开启|启用|关闭|暂停)$/u.test(trimmed)) {
    return { kind: 'toggle', enable: trimmed === '开启' || trimmed === '启用' };
  }

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  let explicitTarget: 'dm' | 'group' | undefined;
  let intervalMinutes: number | undefined;

  for (const token of tokens) {
    if (token === '私聊' || token === '--dm') {
      if (explicitTarget === 'group') {
        return { kind: 'invalid', message: '推送目标不能同时指定「私聊」和「群聊」。' };
      }
      explicitTarget = 'dm';
      continue;
    }
    if (token === '群聊' || token === '--group') {
      if (explicitTarget === 'dm') {
        return { kind: 'invalid', message: '推送目标不能同时指定「私聊」和「群聊」。' };
      }
      explicitTarget = 'group';
      continue;
    }
    const numMatch = /^(?:每\s*)?(\d+)(?:\s*分钟|分|m)?$/iu.exec(token);
    if (numMatch && intervalMinutes === undefined) {
      intervalMinutes = Number(numMatch[1]);
      continue;
    }
    return {
      kind: 'invalid',
      message: `无法识别参数「${token}」。用法：\`/预警频率 <5-60>分钟 [私聊|群聊]\`（例如：\`/预警频率 15分钟\`）。`,
    };
  }

  if (intervalMinutes === undefined) {
    return {
      kind: 'invalid',
      message: '请指定监听间隔分钟数（5–60 的整数），例如：`/预警频率 10分钟` 或 `/预警频率 15分钟`。',
    };
  }

  return {
    kind: 'set',
    intervalMinutes,
    ...(explicitTarget ? { explicitTarget } : {}),
  };
}

export function parseAlertSettingsArgs(rawArgs: string): AlertSettingsParseResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'empty' };
  if (trimmed === '重置' || trimmed === '默认') return { kind: 'reset' };

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const patch: AlertRulesPatch = {};
  const changes: string[] = [];
  let frequencyArgs: string | undefined;

  let i = 0;
  while (i < tokens.length) {
    const key = tokens[i]!;
    const val = tokens[i + 1];
    if (!val) {
      return { kind: 'invalid', message: `参数「${key}」缺少对应的值。可发送 \`/预警设置\` 查看参数格式。` };
    }

    if (key === '频率') {
      const nextTok = tokens[i + 2];
      const hasTargetModifier = nextTok === '私聊' || nextTok === '--dm' || nextTok === '群聊' || nextTok === '--group';
      frequencyArgs = hasTargetModifier ? `${val} ${nextTok}` : val;
      i += hasTargetModifier ? 3 : 2;
      continue;
    }

    i += 2;
    if (key === '涨幅' || key === '上涨') {
      const parsed = parsePercentToken(val, 'positive');
      if (parsed === undefined) {
        return { kind: 'invalid', message: `涨幅阈值「${val}」无效，请输入 0.5–30 之间的数值（例如 \`涨幅 6\`）。` };
      }
      patch.upPct = parsed;
      changes.push(`主板涨幅基准 ≥ +${parsed}%`);
    } else if (key === '跌幅' || key === '下跌') {
      const parsed = parsePercentToken(val, 'negative');
      if (parsed === undefined) {
        return { kind: 'invalid', message: `跌幅阈值「${val}」无效，请输入 0.5–30 之间的数值（例如 \`跌幅 5\`）。` };
      }
      patch.downPct = parsed;
      changes.push(`主板跌幅基准 ≤ ${parsed}%`);
    } else if (key === '双创涨幅' || key === '双创') {
      if (val === '自动' || val === '默认' || val === '清空') {
        patch.chinextUpPct = null;
        if (key === '双创') patch.chinextDownPct = null;
        changes.push('300/688 阈值恢复按主板 2 倍自动缩放');
      } else {
        const parsed = parsePercentToken(val, 'positive');
        if (parsed === undefined) {
          return { kind: 'invalid', message: `双创阈值「${val}」无效，请输入 0.5–30 之间的数值或 \`自动\`。` };
        }
        patch.chinextUpPct = parsed;
        if (key === '双创') {
          patch.chinextDownPct = -parsed;
          changes.push(`300/688 涨跌幅阈值设为 +${parsed}% / -${parsed}%`);
        } else {
          changes.push(`300/688 涨幅阈值设为 +${parsed}%`);
        }
      }
    } else if (key === '双创跌幅') {
      if (val === '自动' || val === '默认' || val === '清空') {
        patch.chinextDownPct = null;
        changes.push('300/688 跌幅恢复按主板 2 倍自动缩放');
      } else {
        const parsed = parsePercentToken(val, 'negative');
        if (parsed === undefined) {
          return { kind: 'invalid', message: `双创跌幅「${val}」无效，请输入 0.5–30 之间的数值或 \`自动\`。` };
        }
        patch.chinextDownPct = parsed;
        changes.push(`300/688 跌幅阈值设为 ${parsed}%`);
      }
    } else if (key === '自适应' || key === '板块自适应') {
      if (/^(?:开|开启|on|true)$/i.test(val)) {
        patch.adaptiveBoardLimit = true;
        changes.push('板块自适应：开启');
      } else if (/^(?:关|关闭|off|false)$/i.test(val)) {
        patch.adaptiveBoardLimit = false;
        changes.push('板块自适应：关闭（统一使用基准阈值）');
      } else {
        return { kind: 'invalid', message: `无法识别自适应开关「${val}」，请填写 \`开\` 或 \`关\`。` };
      }
    } else if (key === '放量' || key === '量比') {
      if (/^(?:关|关闭|off|false)$/i.test(val)) {
        patch.volumeRatioMin = null;
        changes.push('盘中放量：关闭');
      } else if (/^(?:开|开启|on|true)$/i.test(val)) {
        patch.volumeRatioMin = 2.0;
        changes.push('盘中放量：开启（量比 ≥ 2.0 倍）');
      } else {
        const num = Number(val.replace(/倍$/u, ''));
        if (!Number.isFinite(num) || num < 1.2 || num > 20) {
          return { kind: 'invalid', message: `放量倍数「${val}」无效，请输入 1.2–20 之间的数字，或 \`开\`/\`关\`。` };
        }
        patch.volumeRatioMin = Math.round(num * 10) / 10;
        changes.push(`盘中放量：量比 ≥ ${patch.volumeRatioMin.toFixed(1)} 倍`);
      }
    } else if (key === '资金' || key === '主力资金') {
      if (/^(?:开|开启|on|true)$/i.test(val)) {
        patch.fundFlowEnabled = true;
        changes.push('主力资金异动：开启');
      } else if (/^(?:关|关闭|off|false)$/i.test(val)) {
        patch.fundFlowEnabled = false;
        changes.push('主力资金异动：关闭');
      } else {
        return { kind: 'invalid', message: `无法识别资金开关「${val}」，请填写 \`开\` 或 \`关\`。` };
      }
    } else if (key === '公告') {
      if (val === '高危' || val === '重要') {
        patch.noticeMode = 'high_risk';
        changes.push('公告监听：仅高危/重大公告');
      } else if (val === '全部' || val === 'all') {
        patch.noticeMode = 'all';
        changes.push('公告监听：全部事件公告');
      } else if (/^(?:关|关闭|off)$/i.test(val)) {
        patch.noticeMode = 'off';
        changes.push('公告监听：关闭');
      } else {
        return { kind: 'invalid', message: `无法识别公告模式「${val}」，请填写 \`高危\`、\`全部\` 或 \`关\`。` };
      }
    } else if (key === '范围') {
      if (val === '全部' || val === 'all') {
        patch.scope = 'all';
        changes.push('监控范围：全部自选股');
      } else if (val === '持仓' || val === '核心持仓' || val === 'holding') {
        patch.scope = 'holding';
        changes.push('监控范围：仅核心持仓');
      } else {
        return { kind: 'invalid', message: `无法识别范围「${val}」，请填写 \`全部\` 或 \`持仓\`。` };
      }
    } else {
      return { kind: 'invalid', message: `无法识别设置项「${key}」。可发送 \`/预警设置\` 查看支持的配置项。` };
    }
  }

  return {
    kind: 'update',
    patch,
    changes,
    ...(frequencyArgs !== undefined ? { frequencyArgs } : {}),
  };
}

export function parseAlertPriceArgs(rawArgs: string): AlertPriceParseResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'list_all' };

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const target = tokens[0]!;
  const rest = tokens.slice(1);
  if (!rest.length) return { kind: 'query', target };
  if (rest.length === 1 && /^(?:清空|清除|无|取消)$/u.test(rest[0]!)) {
    return { kind: 'clear', target };
  }
  if (rest.length % 2 !== 0) {
    return {
      kind: 'invalid',
      message: '用法：`/预警价格 <代码或名称> 上限 <价格|清空> 下限 <价格|清空>`（如 `/预警价格 600519 上限 1650 下限 1450`）。',
    };
  }

  const patch: { high?: number | null; low?: number | null } = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]!;
    const rawVal = rest[i + 1]!;
    const parsed = parsePriceInput(rawVal);
    if (parsed === undefined) {
      return { kind: 'invalid', message: `价格「${rawVal}」无效，请输入 0–100000 之间的数字或 \`清空\`。` };
    }
    if (key === '上限' || key === '高价' || key === 'high') {
      patch.high = parsed === 'clear' ? null : parsed;
    } else if (key === '下限' || key === '低价' || key === 'low') {
      patch.low = parsed === 'clear' ? null : parsed;
    } else {
      return { kind: 'invalid', message: `无法识别目标价方向「${key}」，仅支持 \`上限\` 或 \`下限\`。` };
    }
  }
  return { kind: 'update', target, patch };
}
