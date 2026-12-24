import type { SVGProps } from 'react';

type McpIconProps = SVGProps<SVGSVGElement> & { size?: number };

/** MCP — разъём (тот же контурный значок, что в настройках, раздел MCP). */
export function McpIcon({ size = 17, ...rest }: McpIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <g transform="rotate(41 12 12)">
        <path d="M9.32 2.02v5.03m5.36-5.03v5.03m-9 0h12.64M6.78 7.05v3.58a5.22 5.22 0 0 0 10.44 0V7.05M12 15.85v2.28c0 2.38 1.37 3.6 3.45 3.6" />
      </g>
    </svg>
  );
}
