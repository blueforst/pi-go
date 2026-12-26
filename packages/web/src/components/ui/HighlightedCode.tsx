import { Fragment, memo } from 'react';
import { tokenizeCode } from '../../lib/markdown';

interface HighlightedCodeProps {
  code: string;
  lang: string;
  enabled?: boolean;
  maxTokens?: number;
}

/** Render the original text verbatim when highlighting is disabled or too costly. */
export const HighlightedCode = memo(function HighlightedCode({ code, lang, enabled = true, maxTokens }: HighlightedCodeProps) {
  if (!enabled) return <>{code}</>;
  return (
    <>
      {tokenizeCode(code, lang, maxTokens).map((token, i) => token.kind === 'plain'
        ? <Fragment key={i}>{token.text}</Fragment>
        : <span key={i} className={`tok-${token.kind}`}>{token.text}</span>)}
    </>
  );
});
