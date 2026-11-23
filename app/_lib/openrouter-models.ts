import type { OpenRouterModel } from "../_types/formatter";

type OpenRouterApiModel = {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  context_length?: unknown;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
    request?: unknown;
  };
};

type OpenRouterModelsResponse = {
  data?: unknown;
};

const zhCollator = new Intl.Collator("zh-Hans-CN");

const parsePrice = (price: unknown) => {
  if (typeof price !== "string" && typeof price !== "number") return 0;

  const parsed = Number(price);
  return Number.isFinite(parsed) ? parsed : 0;
};

const formatPrice = (price: unknown) => {
  const parsed = parsePrice(price);
  if (parsed === 0) return "0";

  return parsed.toString();
};

const isFreeModel = (model: OpenRouterApiModel) => {
  const id = typeof model.id === "string" ? model.id : "";
  if (id === "openrouter/free" || id.endsWith(":free")) return true;

  return (
    parsePrice(model.pricing?.prompt) === 0 &&
    parsePrice(model.pricing?.completion) === 0 &&
    parsePrice(model.pricing?.request) === 0
  );
};

const normalizeModel = (model: OpenRouterApiModel): OpenRouterModel | null => {
  if (typeof model.id !== "string" || typeof model.name !== "string") {
    return null;
  }

  return {
    id: model.id,
    name: model.name,
    description: typeof model.description === "string" ? model.description : "",
    contextLength: typeof model.context_length === "number" ? model.context_length : 0,
    promptPrice: formatPrice(model.pricing?.prompt),
    completionPrice: formatPrice(model.pricing?.completion),
    isFree: isFreeModel(model),
  };
};

const sortModels = (a: OpenRouterModel, b: OpenRouterModel) => {
  if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;

  return zhCollator.compare(a.name, b.name);
};

export function normalizeOpenRouterModels(payload: unknown): OpenRouterModel[] {
  const rawModels = Array.isArray((payload as OpenRouterModelsResponse | null)?.data)
    ? ((payload as OpenRouterModelsResponse).data as unknown[])
    : [];

  return rawModels
    .map((model) => normalizeModel(model as OpenRouterApiModel))
    .filter((model): model is OpenRouterModel => Boolean(model))
    .sort(sortModels);
}
