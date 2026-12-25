import type { IncomingMessage } from '../../im/messages.js';
import type { StockListStore } from './store.js';

export async function handleStockCommand(
  message: IncomingMessage,
  stocks: StockListStore,
  ownerOpenId: string | undefined,
  respond: (text: string) => Promise<void>,
): Promise<void> {
  if (!ownerOpenId) {
    await respond('负责人尚未配置 OWNER_OPEN_ID。');
    return;
  }
  if (message.senderOpenId !== ownerOpenId) {
    await respond('你的 Open ID 尚未配置为股票负责人，无法访问个人清单。');
    return;
  }
  const command = message.text.trim();
  try {
    if (command === '/股票列表') {
      const list = await stocks.list();
      await respond(list.length
        ? `当前股票清单共 ${list.length} 只\n${list.map(stock => `- ${stock.code} ${stock.name}`).join('\n')}`
        : '股票清单为空，可用 /股票添加 <代码> <名称> 添加股票。');
      return;
    }
    const add = /^\/股票添加\s+(\S+)\s+([\s\S]+)$/.exec(command);
    if (add) {
      const code = add[1]!.trim();
      const name = add[2]!.trim();
      if (!code || !name) {
        await respond('命令用法：/股票添加 <代码> <名称>');
        return;
      }
      const result = await stocks.add({ code, name });
      await respond(result === 'added' ? `已添加 ${code} ${name}。` : `股票 ${code} 已在清单中，未重复添加。`);
      return;
    }
    const remove = /^\/股票删除\s+(\S+)$/.exec(command);
    if (remove) {
      const code = remove[1]!.trim();
      const result = await stocks.remove(code);
      await respond(result === 'removed' ? `已删除 ${code}。` : `清单中没有 ${code}，未修改。`);
      return;
    }
    await respond('命令用法：/股票列表、/股票添加 <代码> <名称>、/股票删除 <代码>');
  } catch {
    await respond('股票清单读取或保存失败，请检查清单文件。');
  }
}
