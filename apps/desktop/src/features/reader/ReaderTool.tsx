import type { ButtonHTMLAttributes } from "react";
import { Tooltip } from "../../components/Tooltip";

export function ReaderTool({ label, shortcut, children, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; shortcut?: string }) {
  return <Tooltip label={label} shortcut={shortcut}>
    <button type="button" className={`tool-btn reader-tool ${className}`} aria-label={label} {...props}>{children}</button>
  </Tooltip>;
}
