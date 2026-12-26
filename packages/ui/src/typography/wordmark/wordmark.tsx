import { createUniqueId, type ComponentProps } from "solid-js"

export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  const mask = createUniqueId()
  const maskGradient = createUniqueId()

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      fill="none"
      classList={{
        [props.class ?? ""]: !!props.class,
        "overflow-visible [&_path]:[vector-effect:non-scaling-stroke]": props.outline,
      }}
    >
      <g opacity={props.muted === false ? 1 : 0.6} class="[[data-color-scheme=dark]_&]:opacity-100">
        <g mask={props.fade === false ? undefined : `url(#${mask})`}>
          {/* Theia Code prism/eye mark (`theia-mark.svg`): the eye outline and the `T` pupil in
              currentColor, the lower facet arc redrawn in amber. */}
          <path
            pathLength={props.outline ? 1 : undefined}
            d="M80 256Q256 24 432 256Q256 488 80 256Z"
            fill="none"
            stroke="currentColor"
            stroke-width={props.outline ? 1 : 42}
            stroke-linejoin="round"
          />
          <path
            pathLength={props.outline ? 1 : undefined}
            d="M80 256Q256 488 432 256"
            fill="none"
            stroke="#E8A33D"
            stroke-width={props.outline ? 1 : 42}
          />
          <rect
            x="170"
            y="196"
            width="172"
            height="40"
            rx="8"
            fill={props.outline ? "none" : "currentColor"}
            stroke={props.outline ? "currentColor" : undefined}
            stroke-width={props.outline ? 1 : undefined}
          />
          <rect
            x="236"
            y="196"
            width="40"
            height="124"
            rx="8"
            fill={props.outline ? "none" : "currentColor"}
            stroke={props.outline ? "currentColor" : undefined}
            stroke-width={props.outline ? 1 : undefined}
          />
        </g>
      </g>
      <defs>
        <mask id={mask} style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
          <rect width="512" height="512" fill={`url(#${maskGradient})`} />
        </mask>
        <linearGradient id={maskGradient} x1="256" y1="256" x2="256" y2="512" gradientUnits="userSpaceOnUse">
          <stop stop-color="white" stop-opacity="0.7" />
          <stop offset="1" stop-color="white" stop-opacity="0" />
        </linearGradient>
      </defs>
    </svg>
  )
}
