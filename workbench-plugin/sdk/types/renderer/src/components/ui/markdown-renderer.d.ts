/**
 * The markdown renderer: GitHub-flavored markdown over react-markdown, with a
 * safe link-URI allowance and an optional `linkElement` override (for example
 * to turn links into hover cards).
 *
 * Typography comes from the surrounding container, so this stays a thin
 * pass-through over react-markdown.
 */
import { type ElementType } from 'react';
import { type Options as ReactMarkdownOptions } from 'react-markdown';
/**
 * react-markdown's default URI transformer strips unknown protocols. This
 * keeps fragment, relative, and safe-protocol URIs, and neuters everything
 * else.
 */
export declare function transformMarkdownLinkUri(uri: string): string;
type MarkdownRendererProps = {
    markdown: string;
    /**
     * Custom anchor renderer. Receives standard anchor props (including the
     * transformed `href`); defaults to a plain `<a>`.
     */
    linkElement?: ElementType;
    imageElement?: ElementType;
    /** Run after GitHub-flavored markdown, for a caller's own syntax. */
    remarkPlugins?: ReactMarkdownOptions['remarkPlugins'];
    className?: string;
    headingBaseLevel?: 1 | 2 | 3 | 4 | 5 | 6;
};
export declare function MarkdownRenderer({ markdown, linkElement, imageElement, remarkPlugins, className, headingBaseLevel }: MarkdownRendererProps): import("react").JSX.Element;
export {};
