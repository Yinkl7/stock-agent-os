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

export function buildQuickAddElements(stocks?: StockCardEntry[]): Record<string, unknown>[] {
  if (!stocks?.length) return [];
  const unique: StockCardEntry[] = [];
  const seen = new Set<string>();
  for (const stock of stocks) {
    if (!stock.code || seen.has(stock.code)) continue;
    seen.add(stock.code);
    unique.push(stock);
    if (unique.length >= 6) break;
  }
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
