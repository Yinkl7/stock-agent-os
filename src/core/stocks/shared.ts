import type { Stock } from '../market/types.js';

export function formatStockTags(items: Stock[]): string {
  return items.map(item => `${item.code} ${item.name}`).join('、');
}

export async function checkOwner(
  senderOpenId: string,
  ownerOpenId: string | undefined,
  respond: (text: string) => Promise<void>,
): Promise<boolean> {
  if (!ownerOpenId) {
    await respond('负责人尚未配置 OWNER_OPEN_ID。');
    return false;
  }
  if (senderOpenId !== ownerOpenId) {
    await respond('你的 Open ID 尚未配置为股票负责人，无法访问个人清单。');
    return false;
  }
  return true;
}
