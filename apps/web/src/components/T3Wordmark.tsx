import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
      <image href="/apple-touch-icon.png" width="100" height="100" preserveAspectRatio="xMidYMid meet" />
    </svg>
  );
}
