import {
  buildCleanDataSubQuery,
  buildCleanNoticeSubQuery,
  executeNewsCapability,
} from './capabilities/news-capabilities.js';
import type {
  MemberExecutionInput,
  MemberExecutionResult,
  MemberExecutionStatus,
} from './capabilities/shared.js';
import {
  executeStockCapability,
  runStockResearchCapability,
} from './capabilities/stock-capabilities.js';

export type { MemberExecutionInput, MemberExecutionResult, MemberExecutionStatus };
export { buildCleanDataSubQuery, buildCleanNoticeSubQuery };

export async function executeMemberCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  input.signal.throwIfAborted();
  if (input.targetBot.id === 'news-assistant') {
    return executeNewsCapability(input);
  }
  if (input.targetBot.id === 'stock-assistant') {
    return executeStockCapability(input);
  }
  // 自定义测试机器人等非内置成员：走纯文本研究流程
  return runStockResearchCapability(input, input.evidence.items);
}
