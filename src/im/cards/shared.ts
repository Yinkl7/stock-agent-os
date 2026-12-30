export type CardJson = Record<string, unknown>;

export interface StockCardEntry {
  code: string;
  name: string;
}

export function splitMarkdownAnswer(answer: string, maxLength = 4_000): string[] {
  const chunks: string[] = [];
  let remaining = answer;
  let continuingCodeBlock = false;

  while (Array.from(remaining).length > maxLength) {
    const characters = Array.from(remaining);
    const candidate = characters.slice(0, maxLength).join('');
    const boundary = (text: string): number => {
      const index = candidate.lastIndexOf(text);
      return index < 0 ? -1 : Array.from(candidate.slice(0, index)).length;
    };
    let splitAt = boundary('\n\n');
    if (splitAt < maxLength * 0.5) splitAt = boundary('\n');
    if (splitAt < maxLength * 0.5) splitAt = maxLength;

    const part = characters.slice(0, splitAt).join('').trimEnd();
    remaining = characters.slice(splitAt).join('').trimStart();
    const chunkContent: string = continuingCodeBlock ? `\`\`\`\n${part}` : part;
    continuingCodeBlock = (chunkContent.match(/^\`\`\`/gm)?.length ?? 0) % 2 === 1;
    chunks.push(continuingCodeBlock ? `${chunkContent}\n\`\`\`` : chunkContent);
  }

  if (remaining || chunks.length === 0) {
    const content = continuingCodeBlock ? `\`\`\`\n${remaining}` : remaining;
    const open = (content.match(/^\`\`\`/gm)?.length ?? 0) % 2 === 1;
    chunks.push(open ? `${content}\n\`\`\`` : content);
  }
  return chunks;
}

export function escapeFeishuMarkdown(value: string): string {
  return value.replace(/<(?=\/?[A-Za-z][^>]*>)/g, '<&zwj;');
}

export function estimateCardBytes(card: CardJson): number {
  return Buffer.byteLength(JSON.stringify(card), 'utf8');
}

function uniqueQuickStocks(stocks: StockCardEntry[] | undefined, limit: number, sixDigitOnly = false): StockCardEntry[] {
  if (!stocks?.length) return [];
  const unique: StockCardEntry[] = [];
  const seen = new Set<string>();
  for (const stock of stocks) {
    const code = stock.code.trim();
    if (!code || (sixDigitOnly && !/^\d{6}$/.test(code)) || seen.has(code)) continue;
    seen.add(code);
    unique.push({ code, name: stock.name.trim() });
    if (unique.length >= limit) break;
  }
  return unique;
}

export function buildQuickAddElements(stocks?: StockCardEntry[]): Record<string, unknown>[] {
  const unique = uniqueQuickStocks(stocks, 6);
  if (!unique.length) return [];
  const elements: Record<string, unknown>[] = [{ tag: 'hr' }];
  for (let index = 0; index < unique.length; index += 3) {
    const chunk = unique.slice(index, index + 3);
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: chunk.map(stock => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: stock.name ? `加入清单 ${stock.code} ${stock.name}` : `加入清单 ${stock.code}`,
          },
          type: 'default',
          behaviors: [{ type: 'callback', value: { action: 'stock_quick_add', code: stock.code, name: stock.name } }],
        }],
      })),
    });
  }
  return elements;
}

export function buildQuickActionElements(stocks?: StockCardEntry[]): Record<string, unknown>[] {
  const unique = uniqueQuickStocks(stocks, 3, true);
  if (!unique.length) return [];
  return unique.map(stock => {
    const label = stock.name ? `${stock.code} ${stock.name}` : stock.code;
    return {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: `深度分析 ${label}` },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'stock_quick_analyze', code: stock.code } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: `查近期公告 ${label}` },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'stock_quick_notices', code: stock.code } }],
          }],
        },
      ],
    };
  });
}

export function buildStockFooterElements(
  quickAddStocks?: StockCardEntry[],
  quickActionStocks?: StockCardEntry[],
): Record<string, unknown>[] {
  const addElements = buildQuickAddElements(quickAddStocks);
  const actionElements = buildQuickActionElements(quickActionStocks);
  if (!addElements.length && !actionElements.length) return [];
  if (addElements.length && actionElements.length) {
    return [...addElements, ...actionElements];
  }
  if (addElements.length) return addElements;
  return [{ tag: 'hr' }, ...actionElements];
}
