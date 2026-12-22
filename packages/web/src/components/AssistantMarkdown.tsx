import React, { memo, useEffect, useId, useMemo, useState } from 'react';
import { ArrowsOutSimple, Check, Copy, TextAlignLeft } from '@phosphor-icons/react';
import { parseMarkdownBlocks, tokenizeCode } from '../lib/markdown';
import { useAppStore } from '../store/useAppStore';

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code key={idx} className="dsh-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    const tokens = part.split(/(\*\*[^*]+\*\*|~~[^~]+~~|§\d+§)/g);
    return (
      <React.Fragment key={idx}>
        {tokens.map((tok, ti) => {
          if (tok.startsWith('**') && tok.endsWith('**')) return <strong key={ti}>{tok.slice(2, -2)}</strong>;
          if (tok.startsWith('~~') && tok.endsWith('~~')) return <del key={ti} className="opacity-65">{tok.slice(2, -2)}</del>;
          if (/^§\d+§$/.test(tok)) return <span key={ti} className="text-[11px] font-mono opacity-45 mr-1">{tok}</span>;
          return <React.Fragment key={ti}>{tok}</React.Fragment>;
        })}
      </React.Fragment>
    );
  });
}

const CodeBlockView = memo(function CodeBlockView({ lang, content, incomplete }: { lang: string; content: string; incomplete: boolean }) {
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  // Do not re-tokenize an unfinished fence for every incoming token. A
  // single very large paste can otherwise create tens of thousands of spans.
  const tokens = useMemo(() => incomplete || content.length > 32_768 ? null : tokenizeCode(content, lang),
    [content, lang, incomplete]);

  const onCopy = () => {
    void navigator.clipboard?.writeText(content).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className={`dsh-code-block ${wrap ? 'is-wrap' : ''}`}>
      <div className="dsh-code-head">
        <span className="text-[11.5px] font-mono dsh-text-ter">{lang}</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setWrap((w) => !w)}
            className={`dsh-code-btn ${wrap ? 'is-on' : ''}`}
            title="自动换行"
          >
            <TextAlignLeft size={15} />
          </button>
          <button type="button" onClick={onCopy} className="dsh-code-btn" title="复制代码" style={{ color: copied ? 'var(--dsh-ok)' : undefined }}>
            {copied ? <Check size={15} weight="bold" /> : <Copy size={15} />}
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
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (unclosed) return;
    let cancelled = false;
    (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        const isDark = document.documentElement.dataset.mode === 'dark';
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDark ? 'dark' : 'neutral'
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

  const onCopy = () => {
    void navigator.clipboard?.writeText(content).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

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
          className="p-2.5 overflow-x-auto quiet-scroll flex justify-center"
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

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  streaming = false,
  fontSizeClass
}: {
  text: string;
  streaming?: boolean;
  fontSizeClass: string;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div className={`dsh-prose ${fontSizeClass}`}>
      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1;
        const cursor = streaming && isLast ? <span className="dsh-stream-cursor" /> : null;
        if (block.type === 'code') {
          if (block.lang.toLowerCase() === 'mermaid') {
            return <MermaidBlockView key={idx} content={block.content} unclosed={block.unclosed} />;
          }
          return <CodeBlockView key={idx} lang={block.lang} content={block.content} incomplete={streaming && !!block.unclosed} />;
        }
        if (block.type === 'heading') {
          return block.level === 3 ? (
            <h3 key={idx}>{renderInline(block.text)}{cursor}</h3>
          ) : (
            <h4 key={idx}>{renderInline(block.text)}{cursor}</h4>
          );
        }
        if (block.type === 'hr') {
          return <hr key={idx} className="my-2 border-0 h-px" style={{ background: 'var(--dsh-hairline)' }} />;
        }
        if (block.type === 'quote') {
          return (
            <blockquote key={idx}>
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
            <ul key={idx}>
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
            <ol key={idx}>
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
            <div key={idx} className="my-2 rounded-[11px] overflow-x-auto" style={{ background: 'var(--dsh-code-bg)', border: '1px solid var(--dsh-hairline)' }}>
              <table className="w-full text-left border-collapse text-[12.5px]">
                <thead>
                  <tr style={{ background: 'var(--dsh-code-head)', borderBottom: '1px solid var(--dsh-hairline)' }}>
                    {block.headers.map((h, hi) => (
                      <th key={hi} className="px-2.5 py-1.5 font-semibold">{renderInline(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((r, ri) => (
                    <tr key={ri} style={{ borderTop: ri > 0 ? '1px solid var(--dsh-hairline)' : undefined }}>
                      {r.map((c, ci) => (
                        <td key={ci} className="px-2.5 py-1.5 dsh-text-sec">{renderInline(c)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={idx}>
            {block.lines.map((l, li) => (
              <React.Fragment key={li}>
                {li > 0 && <br />}
                {renderInline(l)}
              </React.Fragment>
            ))}
            {cursor}
          </p>
        );
      })}
    </div>
  );
});
