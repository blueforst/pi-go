import { useAppFields } from '../../store/useAppFields';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import React, { useEffect } from 'react';
import { Brain, CaretRight } from '@phosphor-icons/react';
import { useSettingsColors } from './selectors';

export function PluginsPage() {
  const {
    enabledPlugins, magicContextConfig, setSettingsPage, togglePlugin, fetchMagicContextConfig,
    connectedHostId
  } = useAppFields(
    'enabledPlugins', 'magicContextConfig', 'setSettingsPage', 'togglePlugin',
    'fetchMagicContextConfig', 'connectedHostId'
  );
  const HUE = useSettingsColors();

  useEffect(() => {
    if (connectedHostId) void fetchMagicContextConfig();
  }, [connectedHostId, fetchMagicContextConfig]);

  return (
    <>
      <div className="space-y-1.5">
        <div className="px-3 text-[13px] font-medium dsh-text-sec">扩展插件</div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3 py-2.5 flex items-center justify-between gap-2.5">
            <button
              type="button"
              onClick={() => setSettingsPage('plugin-magic-context')}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-left pressable"
            >
              <span
                className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                style={{ background: HUE.plugins.bg, color: HUE.plugins.fg }}
              >
                <Brain size={19} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[14px] font-medium truncate">Magic Context</span>
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                    style={{
                      background: magicContextConfig?.installed
                        ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                        : 'var(--dsh-pill-bg)',
                      color: magicContextConfig?.installed ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                    }}
                  >
                    {magicContextConfig?.installed ? '宿主机已安装' : '未检测到'}
                  </span>
                </div>
                <div className="text-[11.5px] dsh-text-ter truncate mt-0.5 font-mono">
                  {magicContextConfig?.historianModel
                    ? `摘要：${magicContextConfig.historianModel}${magicContextConfig.settings?.historian.twoPass ? ' · two_pass' : ''}`
                    : '点击配置 Historian、压缩策略、Dreamer、记忆检索与 JSONC'}
                </div>
              </div>
            </button>
            <div className="flex items-center gap-2 shrink-0">
              <button
                aria-pressed={Boolean(enabledPlugins.magicContext)}
                type="button"
                onClick={() => togglePlugin('magicContext')}
                aria-label="开关 Magic Context 插件"
                className="pressable"
              >
                <ToggleSwitch on={Boolean(enabledPlugins.magicContext)} />
              </button>
              <button
                type="button"
                onClick={() => setSettingsPage('plugin-magic-context')}
                className="w-7 h-7 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] dsh-text-ter"
                title="配置 Magic Context"
              >
                <CaretRight size={15} />
              </button>
            </div>
          </div>
        </div>
        <div className="px-3 text-[11px] dsh-text-ter leading-relaxed">
          启用 Magic Context 后，右侧概览将自动添加 Magic Context 组件，并替换对话详情中的原生「上下文」页签以展示实时{' '}
          <span className="font-mono">/ctx-status</span> 状态。点击插件行可配置完整参数。
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="px-3 text-[13px] font-medium dsh-text-sec">对话详情页签</div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {[
            { key: 'trajectory', name: '执行轨迹', desc: '步骤耗时与调用明细（内置）' },
            {
              key: 'context',
              name: '上下文',
              desc: enabledPlugins.magicContext
                ? '已由 Magic Context 插件接管并展示 /ctx-status'
                : '上下文窗口占用、压缩与轮次增长（内置）'
            },
            { key: 'changes', name: '代码改动 Diff', desc: '工作区文件增删与宽幅 Diff（内置）' },
            { key: 'files', name: '工作区文件树', desc: '远端目录浏览与代码预览（内置）' },
            { key: 'tree', name: 'Git 分支', desc: '查看与切换工作区 Git 分支及最近提交（内置）' },
            { key: 'usage', name: '用量统计', desc: 'Token 累计消耗、缓存命中率与生成速率（内置）' }
          ].map((p, i) => (
            <React.Fragment key={p.key}>
              {i > 0 && <div className="dsh-settings-divider" />}
              <button
                aria-pressed={Boolean(enabledPlugins[p.key])}
                type="button"
                onClick={() => togglePlugin(p.key)}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row"
              >
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium truncate">{p.name}</div>
                  <div className="text-xs dsh-text-ter truncate mt-0.5">{p.desc}</div>
                </div>
                <ToggleSwitch on={Boolean(enabledPlugins[p.key])} />
              </button>
            </React.Fragment>
          ))}
        </div>
      </div>
    </>
  );
}
