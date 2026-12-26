import { useCopyFeedback } from './useCopyFeedback';
import React, { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowsOutSimple, Check, Copy, TextAlignLeft } from '@phosphor-icons/react';
import {
  parseMarkdownBlocksIncremental,
  tokenizeCode,
  tokenizeInline,
  type IncrementalMarkdownState,
  type InlineToken,
  type MdBlock
} from '../lib/markdown';
import { useAppStore } from '../store/useAppStore';

function renderTokens(tokens: InlineToken[]): React.ReactNode[] {
  return tokens.map((tok, i) => {
    switch (tok.kind) {
      case 'text':
        return <React.Fragment key={i}>{tok.text}</React.Fragment>;
      case 'code':
        return (
          <code key={i} className="dsh-inline-code">
            {tok.text}
          </code>
        );
      case 'ref':
        return <span key={i} className="text-[11px] font-mono opacity-45 mr-1">{tok.text}</span>;
      case 'link':
        return (
          <a key={i} href={tok.href} target="_blank" rel="noopener noreferrer" className="dsh-link">
            {renderTokens(tok.children)}
          </a>
        );
      case 'strong':
        return <strong key={i}>{renderTokens(tok.children)}</strong>;
      case 'em':
        return <em key={i}>{renderTokens(tok.children)}</em>;
      case 'del':
        return <del key={i} className="opacity-65">{renderTokens(tok.children)}</del>;
      default:
        return null;
    }
  });
}

function renderInline(text: string): React.ReactNode[] {
  return renderTokens(tokenizeInline(text));
}

const CodeBlockView = memo(function CodeBlockView({ lang, content, incomplete }: { lang: string; content: string; incomplete: boolean }) {
  const [wrap, setWrap] = useState(false);
  const { copiedKey, copyText } = useCopyFeedback();
  const copied = copiedKey === 'source';
  // Do not re-tokenize an unfinished fence for every incoming token. A
  // single very large paste can otherwise create tens of thousands of spans.
  const tokens = useMemo(() => {
    if (incomplete || content.length > 32_768) return null;
    const result = tokenizeCode(content, lang);
    return result.length <= 2000 ? result : null;
  }, [content, lang, incomplete]);

  const onCopy = () => void copyText('source', content);

  const lineCount = useMemo(() => (content ? content.replace(/\n$/, '').split('\n').length : 0), [content]);

  return (
    <div className={`dsh-code-block ${wrap ? 'is-wrap' : ''}`}>
      <div className="dsh-code-head">
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="dsh-code-lang">{lang || 'text'}</span>
          {lineCount > 1 && <span className="text-[10.5px] tabular dsh-text-ter">{lineCount} 行</span>}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setWrap((w) => !w)}
            className={`dsh-code-btn ${wrap ? 'is-on' : ''}`}
            title="自动换行"
            aria-pressed={wrap}
          >
            <TextAlignLeft size={15} />
          </button>
          <button
            type="button"
            onClick={onCopy}
            className={`dsh-code-btn dsh-code-copy ${copied ? 'is-copied' : ''}`}
            title="复制代码"
          >
            {copied ? <Check size={14} weight="bold" className="dsh-check-pop" /> : <Copy size={15} />}
            <span className="dsh-code-copy-label">{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>
      <pre className="dsh-code-pre">
        <code>
          {tokens === null ? content : tokens.map((t, i) =>
            t.kind === 'plain' ? (
              <React.Fragment key={i}>{t.text}</React.Fragment>
            ) : (
              <span key={i} className={`tok-${t.kind}`}>
                {t.text}
              </span>
            )
          )}
        </code>
      </pre>
    </div>
  );
});

const MermaidBlockView = memo(function MermaidBlockView({ content, unclosed }: { content: string; unclosed?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const themePref = useAppStore((s) => s.themePref);
  const setActiveSheet = useAppStore((s) => s.setActiveSheet);
  const [mode, setMode] = useState<'preview' | 'source'>(unclosed ? 'source' : 'preview');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState(false);
  const { copiedKey, copyText } = useCopyFeedback();
  const copied = copiedKey === 'source';
  const svgHostRef = useRef<HTMLDivElement>(null);

  // Wide diagrams would otherwise shrink to unreadable text: never scale below
  // ~62% of natural size and let the block scroll horizontally instead.
  useEffect(() => {
    const el = svgHostRef.current?.querySelector('svg');
    if (!el) return;
    const natural = el.viewBox?.baseVal?.width || 0;
    if (natural <= 0) return;
    el.style.maxWidth = 'none';
    el.style.width = `min(${Math.round(natural)}px, max(100%, ${Math.round(natural * 0.62)}px))`;
    el.style.height = 'auto';
  }, [svg, mode]);

  useEffect(() => {
    if (unclosed) return;
    let cancelled = false;
    (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        const isDark = document.documentElement.dataset.mode === 'dark';
        const css = getComputedStyle(document.documentElement);
        // Mermaid's color math only parses hex / rgb(a); custom oklch accents fall back to the preset blue.
        const v = (name: string, fallback: string) => {
          const val = css.getPropertyValue(name).trim();
          return /^(#|rgb)/i.test(val) ? val : fallback;
        };
        const accent = v('--dsh-accent', isDark ? '#97B1F0' : '#4B67B4');
        const text = v('--dsh-text', isDark ? '#EDF0F7' : '#161A26');
        const textSec = v('--dsh-text-secondary', isDark ? '#A1AABF' : '#586074');
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
          fontFamily: getComputedStyle(document.body).fontFamily,
          themeVariables: {
            darkMode: isDark,
            fontSize: '14px',
            background: 'transparent',
            primaryColor: isDark ? '#262D40' : '#EEF2FC',
            primaryBorderColor: `${accent}`,
            primaryTextColor: text,
            secondaryColor: isDark ? '#2A2F3D' : '#F4F6FB',
            tertiaryColor: isDark ? '#1F2433' : '#FFFFFF',
            lineColor: textSec,
            textColor: text,
            mainBkg: isDark ? '#262D40' : '#EEF2FC',
            nodeBorder: accent,
            clusterBkg: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(75,103,180,0.04)',
            clusterBorder: isDark ? 'rgba(255,255,255,0.14)' : 'rgba(20,30,56,0.14)',
            edgeLabelBackground: isDark ? '#1C2130' : '#FFFFFF',
            actorBkg: isDark ? '#262D40' : '#EEF2FC',
            actorBorder: accent,
            noteBkgColor: isDark ? '#3A3424' : '#FFF6DD',
            noteBorderColor: isDark ? '#6B5B33' : '#E8D39A'
          }
        });
        const rendered = await mermaid.render(`mmd_${uid}_${Date.now()}`, content);
        if (!cancelled) {
          setSvg(rendered.svg);
          setError(false);
        }
      } catch {
        if (!cancelled) {
          setError(true);
          setMode('source');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [content, unclosed, themePref, uid]);

  const onCopy = () => void copyText('source', content);

  return (
    <div className="dsh-code-block">
      <div className="dsh-code-head">
        <div className="flex items-center gap-2">
          <span className="text-[11.5px] font-mono dsh-text-ter">mermaid</span>
          {!error && svg && (
            <div className="inline-flex items-center p-0.5 rounded-full text-[11px]" style={{ background: 'var(--dsh-pill-bg)' }}>
              <button
                type="button"
                onClick={() => setMode('preview')}
                className={`px-2 py-0.5 rounded-full transition-colors ${mode === 'preview' ? 'font-medium' : 'dsh-text-sec'}`}
                style={{ background: mode === 'preview' ? 'var(--dsh-glass-strong)' : 'transparent' }}
              >
                图表
              </button>
              <button
                type="button"
                onClick={() => setMode('source')}
                className={`px-2 py-0.5 rounded-full transition-colors ${mode === 'source' ? 'font-medium' : 'dsh-text-sec'}`}
                style={{ background: mode === 'source' ? 'var(--dsh-glass-strong)' : 'transparent' }}
              >
                源码
              </button>
            </div>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          {svg && (
            <button
              type="button"
              onClick={() => setActiveSheet('mermaid', svg)}
              className="dsh-code-btn"
              title="放大预览"
            >
              <ArrowsOutSimple size={15} />
            </button>
          )}
          <button type="button" onClick={onCopy} className="dsh-code-btn" title="复制源码" style={{ color: copied ? 'var(--dsh-ok)' : undefined }}>
            {copied ? <Check size={15} weight="bold" /> : <Copy size={15} />}
          </button>
        </div>
      </div>
      {mode === 'preview' && svg ? (
        <div
          ref={svgHostRef}
          className="dsh-mermaid p-3 overflow-x-auto quiet-scroll"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="dsh-code-pre">
          <code>{content}</code>
        </pre>
      )}
    </div>
  );
});

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  streamingTail
}: {
  block: MdBlock;
  streamingTail: boolean;
}) {
  const cursor = streamingTail ? <span className="dsh-stream-cursor" /> : null;
  if (block.type === 'code') {
    if (block.lang.toLowerCase() === 'mermaid') {
      return <MermaidBlockView content={block.content} unclosed={block.unclosed} />;
    }
    return <CodeBlockView lang={block.lang} content={block.content} incomplete={streamingTail && !!block.unclosed} />;
  }
  if (block.type === 'heading') {
    return block.level === 3 ? (
      <h3>{renderInline(block.text)}{cursor}</h3>
    ) : (
      <h4>{renderInline(block.text)}{cursor}</h4>
    );
  }
  if (block.type === 'hr') {
    return <hr className="my-2 border-0 h-px" style={{ background: 'var(--dsh-hairline)' }} />;
  }
  if (block.type === 'quote') {
    return (
      <blockquote>
        {block.lines.map((l, li) => (
          <React.Fragment key={li}>
            {li > 0 && <br />}
            {renderInline(l)}
          </React.Fragment>
        ))}
        {cursor}
      </blockquote>
    );
  }
  if (block.type === 'ul') {
    return (
      <ul>
        {block.items.map((it, li) => (
          <li key={li}>
            {renderInline(it)}
            {li === block.items.length - 1 ? cursor : null}
          </li>
        ))}
      </ul>
    );
  }
  if (block.type === 'ol') {
    return (
      <ol>
        {block.items.map((it, li) => (
          <li key={li}>
            {renderInline(it)}
            {li === block.items.length - 1 ? cursor : null}
          </li>
        ))}
      </ol>
    );
  }
  if (block.type === 'table') {
    return (
      <div className="my-2 rounded-[11px] overflow-x-auto" style={{ background: 'var(--dsh-code-bg)', border: '1px solid var(--dsh-hairline)' }}>
        <table className="w-full text-left border-collapse text-[12.5px]">
          <thead>
            <tr style={{ background: 'var(--dsh-code-head)', borderBottom: '1px solid var(--dsh-hairline)' }}>
              {block.headers.map((h, hi) => (
                <th key={hi} className="px-2.5 py-1.5 font-semibold whitespace-nowrap">{renderInline(h)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((r, ri) => (
              <tr key={ri} style={{ borderTop: ri > 0 ? '1px solid var(--dsh-hairline)' : undefined }}>
                {r.map((c, ci) => (
                  <td key={ci} className={`px-2.5 py-1.5 dsh-text-sec align-top ${c.length <= 16 ? 'whitespace-nowrap' : 'min-w-[8em]'}`}>
                    {renderInline(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <p>
      {block.lines.map((l, li) => (
        <React.Fragment key={li}>
          {li > 0 && <br />}
          {renderInline(l)}
        </React.Fragment>
      ))}
      {cursor}
    </p>
  );
});

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  streaming = false,
  fontSizeClass
}: {
  text: string;
  streaming?: boolean;
  fontSizeClass: string;
}) {
  const parseCacheRef = useRef<IncrementalMarkdownState | null>(null);
  const items = useMemo(() => {
    const next = parseMarkdownBlocksIncremental(parseCacheRef.current, text);
    parseCacheRef.current = next;
    return next.items;
  }, [text]);

  return (
    <div className={`dsh-prose ${fontSizeClass}`}>
      {items.map((item, idx) => (
        <MarkdownBlockView key={idx} block={item.block} streamingTail={streaming && idx === items.length - 1} />
      ))}
    </div>
  );
});
