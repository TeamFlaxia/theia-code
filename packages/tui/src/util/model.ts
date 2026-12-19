import type { ModelInfo } from "@opencode/client"

export function parse(value: string) {
  const [providerID, ...modelID] = value.split("/")
  return { providerID, modelID: modelID.join("/") }
}

export function formatRef(model: { providerID: string; id: string; variant?: string }) {
  return [model.providerID, model.id, model.variant].filter((value) => value !== undefined).join("/")
}

export function modelLabel(
  model: { providerID: string; id: string; variant?: string } | undefined,
  models?: readonly Pick<ModelInfo, "providerID" | "id" | "name">[],
) {
  if (!model) return
  const reference = model.providerID ? `${model.providerID}/${model.id}` : model.id
  const name = models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.name
  const variant = model.variant && model.variant !== "default" ? ` (${model.variant})` : ""
  return `${name ?? reference}${variant}`
}

export function subagentModelLabel(
  value: string | undefined,
  models?: readonly Pick<ModelInfo, "providerID" | "id" | "name">[],
) {
  if (!value) return
  const [reference, variant] = value.split("#")
  const separator = reference.indexOf("/")
  const providerID = separator === -1 ? "" : reference.slice(0, separator)
  const modelID = separator === -1 ? reference : reference.slice(separator + 1)
  return modelLabel({ providerID, id: modelID, variant }, models)
}

export function switchLabel(
  model: { providerID: string; id: string; variant?: string },
  models?: readonly { providerID: string; id: string; name: string }[],
  previous?: { providerID: string; id: string; variant?: string },
) {
  if (previous?.providerID === model.providerID && previous.id === model.id)
    return `Switched variant to ${model.variant ?? "default"}`
  const display = models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.name
  if (display === undefined) return `Switched model to ${formatRef(model)}`
  const variant = model.variant && model.variant !== "default" ? ` (${model.variant})` : ""
  return `Switched model to ${display}${variant}`
}
