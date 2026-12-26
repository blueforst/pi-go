import type { SlashCommandInfo } from '@pi-go/protocol';

// A leading absolute path such as /tmp/a.txt is a normal prompt. Keep
// commands with path arguments and explicitly registered names reserved.
export function isSlashCommand(text: string, commands: readonly SlashCommandInfo[]): boolean {
  const name = /^\/\S*/.exec(text)?.[0];
  return !!name && (!name.includes('/', 1) || commands.some(c => c.name === name));
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: '/new', description: '新建空白对话', source: 'builtin' },
  { name: '/model', description: '切换模型与思考深度（已勾选模型）', source: 'builtin' },
  { name: '/compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: '/tree', description: '在右侧打开对话分支树', source: 'builtin' },
  { name: '/fork', description: '从指定或最近一条用户消息分叉出新对话', source: 'builtin', usage: '/fork [entryId]' },
  { name: '/name', description: '重命名当前对话', source: 'builtin', usage: '/name <新标题>' },
  { name: '/abort', description: '中止当前正在运行的生成', source: 'builtin' }
];
