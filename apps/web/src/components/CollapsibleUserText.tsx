import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { classNames } from "../utils";

const COLLAPSED_LINES = 10;

type CollapsibleUserTextProps = {
  text: string;
};

export function CollapsibleUserText({ text }: CollapsibleUserTextProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [collapsible, setCollapsible] = useState(false);
  const [collapsedHeight, setCollapsedHeight] = useState<number | null>(null);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const measure = () => {
      const style = window.getComputedStyle(content);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const fontSize = Number.parseFloat(style.fontSize);
      const measuredLineHeight = Number.isFinite(lineHeight)
        ? lineHeight
        : (Number.isFinite(fontSize) ? fontSize : 14) * 1.6;
      const maxHeight = measuredLineHeight * COLLAPSED_LINES;
      setCollapsedHeight(maxHeight);
      setCollapsible(content.scrollHeight > maxHeight + 1);
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [text]);

  const clamped = collapsible && !expanded && collapsedHeight !== null;

  return (
    <div className="collapsible-user-text">
      <div
        ref={contentRef}
        className={classNames("user-text-content", clamped && "is-clamped")}
        style={clamped ? { maxHeight: collapsedHeight } : undefined}
      >
        {text}
      </div>
      {clamped ? <div className="user-text-fade" aria-hidden="true" /> : null}
      {collapsible ? (
        <button
          type="button"
          className="user-text-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDown
            size={12}
            className={classNames("user-text-toggle-icon", expanded && "expanded")}
          />
          {expanded ? "收起" : "展开全文"}
        </button>
      ) : null}
    </div>
  );
}
