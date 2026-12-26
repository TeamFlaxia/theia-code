import { type ComponentProps } from "solid-js"

// Theia Code prism/eye mark (`theia-mark.svg`): the eye outline and the `T` pupil in the strong
// icon color, the lower facet arc in amber.

const MARK_PATHS = {
  eye: "M80 256Q256 24 432 256Q256 488 80 256Z",
  facet: "M80 256Q256 488 432 256",
} as const

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-mark-eye" d={MARK_PATHS.eye} stroke="var(--icon-strong-base)" stroke-width="42" stroke-linejoin="round" />
      <path data-slot="logo-mark-facet" d={MARK_PATHS.facet} stroke="#E8A33D" stroke-width="42" />
      <rect data-slot="logo-mark-t-bar" x="170" y="196" width="172" height="40" rx="8" fill="var(--icon-strong-base)" />
      <rect data-slot="logo-mark-t-stem" x="236" y="196" width="40" height="124" rx="8" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={MARK_PATHS.eye} stroke="var(--icon-strong-base)" stroke-width="42" stroke-linejoin="round" />
      <path d={MARK_PATHS.facet} stroke="#E8A33D" stroke-width="42" />
      <rect x="170" y="196" width="172" height="40" rx="8" fill="var(--icon-strong-base)" />
      <rect x="236" y="196" width="40" height="124" rx="8" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <g>
        <path d="M102.5625 21Q117 1.9688 131.4375 21Q117 40.0312 102.5625 21Z" stroke="var(--icon-strong-base)" stroke-width="3.4453" stroke-linejoin="round" />
        <path d="M102.5625 21Q117 40.0312 131.4375 21" stroke="#E8A33D" stroke-width="3.4453" />
        <rect x="109.9453" y="16.0781" width="14.1094" height="3.2812" rx="0.6562" fill="var(--icon-strong-base)" />
        <rect x="115.3594" y="16.0781" width="3.2812" height="10.1719" rx="0.6562" fill="var(--icon-strong-base)" />
      </g>
    </svg>
  )
}
