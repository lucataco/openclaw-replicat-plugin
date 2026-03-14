import { Type } from "@sinclair/typebox";

const REPLICATE_API_BASE = "https://api.replicate.com/v1";

function getApiToken(api: any): string {
  const fromConfig = api.config?.plugins?.entries?.replicate?.config?.apiToken;
  if (fromConfig) return fromConfig;

  const fromEnv = process.env.REPLICATE_API_TOKEN;
  if (fromEnv) return fromEnv;

  throw new Error(
    "Replicate API token not found. Set REPLICATE_API_TOKEN env var or " +
      "plugins.entries.replicate.config.apiToken in openclaw.json"
  );
}

function authHeaders(apiToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SearchModelResult {
  model: {
    url: string;
    owner: string;
    name: string;
    description: string;
    run_count: number;
    cover_image_url?: string;
    latest_version?: { id: string };
  };
  metadata: {
    tags?: string[];
    generated_description?: string;
  };
}

interface ModelDetail {
  is_official?: boolean;
  created_at?: string;
}

interface SearchResponse {
  models: SearchModelResult[];
  collections?: Array<{ name: string; slug: string; description: string }>;
}

interface ModelResponse {
  owner: string;
  name: string;
  description: string;
  latest_version?: {
    id: string;
    openapi_schema?: {
      components?: {
        schemas?: {
          Input?: { properties?: Record<string, unknown> };
          Output?: unknown;
        };
      };
    };
  };
}

interface PredictionResponse {
  id: string;
  status: string;
  output: unknown;
  error: string | null;
  logs: string | null;
  metrics?: { predict_time?: number };
  urls?: { get?: string; web?: string };
}

export default function register(api: any) {
  // ── replicate_search ───────────────────────────────────

  api.registerTool({
    name: "replicate_search",
    description:
      "Search for models on Replicate. Returns model names, descriptions, run counts, " +
      "official status, and tags. Use this to find models for image generation, text " +
      "generation, audio, video, etc.",
    parameters: Type.Object({
      query: Type.String({
        description:
          "Search query (e.g. 'image generation', 'lip sync', 'text to speech')",
      }),
    }),
    async execute(_id: string, params: { query: string }) {
      const apiToken = getApiToken(api);
      const url = `${REPLICATE_API_BASE}/search?query=${encodeURIComponent(params.query)}`;
      const response = await fetch(url, { headers: authHeaders(apiToken) });

      if (!response.ok) {
        const error = await response.text();
        return {
          content: [
            { type: "text", text: `ERROR: Search failed (${response.status}): ${error}` },
          ],
        };
      }

      const data = (await response.json()) as SearchResponse;
      if (!data.models?.length) {
        return { content: [{ type: "text", text: "No models found." }] };
      }

      const details = await Promise.all(
        data.models.map(async (r): Promise<ModelDetail> => {
          const res = await fetch(
            `${REPLICATE_API_BASE}/models/${r.model.owner}/${r.model.name}`,
            { headers: authHeaders(apiToken) }
          );
          if (!res.ok) return {};
          const d = (await res.json()) as {
            is_official?: boolean;
            created_at?: string;
          };
          return { is_official: d.is_official, created_at: d.created_at };
        })
      );

      const lines = data.models.map((r, i) => {
        const m = r.model;
        const d = details[i];
        const created = d.created_at
          ? ` (created ${d.created_at.slice(0, 10)})`
          : "";
        const official = d.is_official ? " [official]" : "";
        const parts = [
          `**${m.owner}/${m.name}** -- ${m.run_count.toLocaleString()} runs${created}${official}`,
          m.description ? `  ${m.description}` : null,
          r.metadata.tags?.length
            ? `  Tags: ${r.metadata.tags.join(", ")}`
            : null,
          r.metadata.generated_description
            ? `  ${r.metadata.generated_description}`
            : null,
        ];
        return parts.filter(Boolean).join("\n");
      });

      let result = lines.join("\n\n");

      if (data.collections?.length) {
        result += "\n\n---\n**Related collections:**\n";
        result += data.collections
          .map(
            (c) =>
              `- [${c.name}](https://replicate.com/collections/${c.slug}): ${c.description}`
          )
          .join("\n");
      }

      return { content: [{ type: "text", text: result }] };
    },
  });

  // ── replicate_schema ───────────────────────────────────

  api.registerTool({
    name: "replicate_schema",
    description:
      "Get the input/output schema for a Replicate model. Use this before running a " +
      "model to understand what inputs it accepts and what it returns.",
    parameters: Type.Object({
      model: Type.String({
        description:
          "Model identifier in 'owner/name' format (e.g. 'black-forest-labs/flux-schnell')",
      }),
    }),
    async execute(_id: string, params: { model: string }) {
      const apiToken = getApiToken(api);
      const url = `${REPLICATE_API_BASE}/models/${params.model}`;
      const response = await fetch(url, { headers: authHeaders(apiToken) });

      if (!response.ok) {
        const error = await response.text();
        return {
          content: [
            {
              type: "text",
              text: `ERROR: Failed to get model (${response.status}): ${error}`,
            },
          ],
        };
      }

      const data = (await response.json()) as ModelResponse;

      const parts = [`# ${data.owner}/${data.name}`, data.description];

      if (data.latest_version?.id) {
        parts.push(`\nLatest version: \`${data.latest_version.id}\``);
        parts.push(
          `Run as: \`${data.owner}/${data.name}:${data.latest_version.id}\``
        );
      }

      const schema =
        data.latest_version?.openapi_schema?.components?.schemas;
      if (schema?.Input?.properties) {
        parts.push(
          "\n## Input schema\n```json\n" +
            JSON.stringify(schema.Input.properties, null, 2) +
            "\n```"
        );
      }
      if (schema?.Output) {
        parts.push(
          "\n## Output schema\n```json\n" +
            JSON.stringify(schema.Output, null, 2) +
            "\n```"
        );
      }

      return { content: [{ type: "text", text: parts.join("\n") }] };
    },
  });

  // ── replicate_run ──────────────────────────────────────

  api.registerTool({
    name: "replicate_run",
    description:
      "Run a model on Replicate. Tries sync mode (up to 60s wait). If the model isn't " +
      "done yet, polls every 2 seconds until completion, collecting logs along the way. " +
      "For official models use 'owner/name'. For community models use " +
      "'owner/name:version_id'. Use replicate_schema first to understand the model's inputs.",
    parameters: Type.Object({
      model: Type.String({
        description:
          "Model identifier. Official: 'owner/name' (e.g. 'black-forest-labs/flux-schnell'). " +
          "Community: 'owner/name:version_id'.",
      }),
      input: Type.Record(Type.String(), Type.Unknown(), {
        description: "Model input parameters as a JSON object",
      }),
    }),
    async execute(
      _id: string,
      params: { model: string; input: Record<string, unknown> }
    ) {
      const apiToken = getApiToken(api);
      const hasVersion = params.model.includes(":");

      const url = hasVersion
        ? `${REPLICATE_API_BASE}/predictions`
        : `${REPLICATE_API_BASE}/models/${params.model}/predictions`;
      const body = hasVersion
        ? { version: params.model.split(":")[1], input: params.input }
        : { input: params.input };

      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...authHeaders(apiToken),
          Prefer: "wait=60",
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const error = await response.text();
        return {
          content: [
            {
              type: "text",
              text: `ERROR: Prediction failed (${response.status}): ${error}`,
            },
          ],
        };
      }

      let prediction = (await response.json()) as PredictionResponse;
      const predictionUrl = `https://replicate.com/p/${prediction.id}`;

      if (prediction.status === "failed") {
        return {
          content: [
            {
              type: "text",
              text: `ERROR: Prediction ${prediction.id} failed: ${prediction.error}\n\n${predictionUrl}`,
            },
          ],
        };
      }

      if (prediction.status === "succeeded") {
        const time = prediction.metrics?.predict_time;
        const timeStr = time ? ` (${time.toFixed(2)}s)` : "";
        return {
          content: [
            {
              type: "text",
              text:
                `Prediction ${prediction.id} succeeded${timeStr}.\n\n${predictionUrl}\n\n` +
                `Output:\n${JSON.stringify(prediction.output, null, 2)}`,
            },
          ],
        };
      }

      // Poll until complete
      let allLogs = prediction.logs || "";
      const getUrl =
        prediction.urls?.get ??
        `${REPLICATE_API_BASE}/predictions/${prediction.id}`;

      while (
        prediction.status !== "succeeded" &&
        prediction.status !== "failed" &&
        prediction.status !== "canceled"
      ) {
        await sleep(2000);

        const pollRes = await fetch(getUrl, {
          headers: authHeaders(apiToken),
        });
        if (!pollRes.ok) {
          const error = await pollRes.text();
          return {
            content: [
              {
                type: "text",
                text: `ERROR: Failed to poll prediction (${pollRes.status}): ${error}`,
              },
            ],
          };
        }

        prediction = (await pollRes.json()) as PredictionResponse;

        if (prediction.logs && prediction.logs.length > allLogs.length) {
          allLogs = prediction.logs;
        }
      }

      if (prediction.status === "failed") {
        return {
          content: [
            {
              type: "text",
              text:
                `ERROR: Prediction ${prediction.id} failed: ${prediction.error}\n\n${predictionUrl}` +
                (allLogs ? `\n\nLogs:\n${allLogs}` : ""),
            },
          ],
        };
      }

      if (prediction.status === "canceled") {
        return {
          content: [
            {
              type: "text",
              text: `Prediction ${prediction.id} was canceled.\n\n${predictionUrl}`,
            },
          ],
        };
      }

      const time = prediction.metrics?.predict_time;
      const timeStr = time ? ` (${time.toFixed(2)}s)` : "";
      return {
        content: [
          {
            type: "text",
            text:
              `Prediction ${prediction.id} succeeded${timeStr}.\n\n${predictionUrl}\n\n` +
              `Output:\n${JSON.stringify(prediction.output, null, 2)}` +
              (allLogs ? `\n\nLogs:\n${allLogs}` : ""),
          },
        ],
      };
    },
  });

  // ── replicate_whoami ───────────────────────────────────

  api.registerTool({
    name: "replicate_whoami",
    description:
      "Get the Replicate username for the currently authenticated user.",
    parameters: Type.Object({}),
    async execute() {
      const apiToken = getApiToken(api);
      const res = await fetch(`${REPLICATE_API_BASE}/account`, {
        headers: authHeaders(apiToken),
      });
      if (!res.ok) {
        const error = await res.text();
        return {
          content: [
            {
              type: "text",
              text: `ERROR: Failed to get account info (${res.status}): ${error}`,
            },
          ],
        };
      }
      const data = (await res.json()) as {
        type: string;
        username: string;
        name: string;
      };
      return {
        content: [
          {
            type: "text",
            text: `Logged in as: ${data.username} (${data.name}, type: ${data.type})`,
          },
        ],
      };
    },
  });
}
