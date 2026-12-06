// Built-in snapshot of OpenRouter’s public provider directory (`GET /api/v1/providers`),
// used so provider pickers are populated immediately in every UI (including New connection
// before a connection is saved, and while live `/providers` is loading or unreachable).
// Live `ListOpenRouterProviders` results merge on top of this list.
import { OpenRouterProviderCatalogEntry } from "./openrouterRouting.ts"

interface BuiltinOpenRouterProvider {
  readonly slug: string
  readonly name: string
  readonly headquarters?: string
  readonly datacenters?: ReadonlyArray<string>
}

const RAW_OPENROUTER_PROVIDERS: ReadonlyArray<BuiltinOpenRouterProvider> = [
  {
    slug: "ai21",
    name: "AI21",
    headquarters: "IL"
  },
  {
    slug: "aion-labs",
    name: "AionLabs",
    headquarters: "IL"
  },
  {
    slug: "akashml",
    name: "AkashML",
    headquarters: "US"
  },
  {
    slug: "alibaba",
    name: "Alibaba",
    headquarters: "SG",
    datacenters: ["SG", "CN"]
  },
  {
    slug: "amazon-bedrock",
    name: "Amazon Bedrock",
    headquarters: "US"
  },
  {
    slug: "amazon-nova",
    name: "Amazon Nova",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "ambient",
    name: "Ambient",
    headquarters: "US"
  },
  {
    slug: "antdigital",
    name: "Ant Digital",
    headquarters: "SG",
    datacenters: ["SG", "MY"]
  },
  {
    slug: "anthropic",
    name: "Anthropic",
    headquarters: "US"
  },
  {
    slug: "arcee-ai",
    name: "Arcee AI",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "assemblyai",
    name: "AssemblyAI",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "atlas-cloud",
    name: "AtlasCloud",
    headquarters: "US"
  },
  {
    slug: "avian",
    name: "Avian",
    headquarters: "US"
  },
  {
    slug: "azure",
    name: "Azure",
    headquarters: "US"
  },
  {
    slug: "baidu",
    name: "Baidu",
    headquarters: "CN"
  },
  {
    slug: "baseten",
    name: "BaseTen",
    headquarters: "US"
  },
  {
    slug: "black-forest-labs",
    name: "Black Forest Labs",
    headquarters: "DE"
  },
  {
    slug: "celeris",
    name: "Celeris",
    headquarters: "AU",
    datacenters: ["US"]
  },
  {
    slug: "cerebras",
    name: "Cerebras",
    headquarters: "US"
  },
  {
    slug: "chutes",
    name: "Chutes",
    headquarters: "US"
  },
  {
    slug: "cirrascale",
    name: "Cirrascale"
  },
  {
    slug: "clarifai",
    name: "Clarifai",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "claude-on-aws",
    name: "Claude Platform on AWS",
    headquarters: "US"
  },
  {
    slug: "cloudflare",
    name: "Cloudflare",
    headquarters: "US"
  },
  {
    slug: "cohere",
    name: "Cohere",
    headquarters: "CA"
  },
  {
    slug: "coreweave",
    name: "CoreWeave",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "cosine",
    name: "Cosine"
  },
  {
    slug: "crucible",
    name: "Crucible"
  },
  {
    slug: "crusoe",
    name: "Crusoe",
    headquarters: "US"
  },
  {
    slug: "darkbloom",
    name: "Darkbloom",
    headquarters: "US"
  },
  {
    slug: "databricks",
    name: "Databricks",
    headquarters: "US"
  },
  {
    slug: "decart",
    name: "Decart",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "deepgram",
    name: "Deepgram",
    headquarters: "US"
  },
  {
    slug: "deepinfra",
    name: "DeepInfra",
    headquarters: "US"
  },
  {
    slug: "deepseek",
    name: "DeepSeek",
    headquarters: "CN"
  },
  {
    slug: "dekallm",
    name: "DekaLLM",
    headquarters: "ID",
    datacenters: ["ID"]
  },
  {
    slug: "digitalocean",
    name: "DigitalOcean",
    headquarters: "US"
  },
  {
    slug: "doubleword",
    name: "Doubleword",
    headquarters: "GB",
    datacenters: [
      "US",
      "AU",
      "JP",
      "IN",
      "DE",
      "IL",
      "GB",
      "FR",
      "FI",
      "ES",
      "IS",
      "CA",
      "IE",
      "NL",
      "SE",
      "BE",
      "IT",
      "PL",
      "SG",
      "KR"
    ]
  },
  {
    slug: "elevenlabs",
    name: "ElevenLabs",
    headquarters: "GB"
  },
  {
    slug: "fake-provider",
    name: "FakeProvider",
    headquarters: "US"
  },
  {
    slug: "featherless",
    name: "Featherless",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "fireworks",
    name: "Fireworks",
    headquarters: "US"
  },
  {
    slug: "fish-audio",
    name: "Fish Audio",
    headquarters: "US"
  },
  {
    slug: "friendli",
    name: "Friendli",
    headquarters: "US"
  },
  {
    slug: "gmicloud",
    name: "GMICloud",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "google-vertex",
    name: "Google",
    headquarters: "US"
  },
  {
    slug: "google-ai-studio",
    name: "Google AI Studio",
    headquarters: "US"
  },
  {
    slug: "groq",
    name: "Groq",
    headquarters: "US"
  },
  {
    slug: "heygen",
    name: "HeyGen",
    headquarters: "US"
  },
  {
    slug: "inception",
    name: "Inception"
  },
  {
    slug: "inceptron",
    name: "Inceptron",
    headquarters: "SE",
    datacenters: ["FI"]
  },
  {
    slug: "inferact-vllm",
    name: "Inferact vLLM",
    headquarters: "US",
    datacenters: ["US", "FI"]
  },
  {
    slug: "inference-net",
    name: "InferenceNet",
    headquarters: "US"
  },
  {
    slug: "infermatic",
    name: "Infermatic"
  },
  {
    slug: "inflection",
    name: "Inflection"
  },
  {
    slug: "io-net",
    name: "Io Net",
    headquarters: "US"
  },
  {
    slug: "ionstream",
    name: "Ionstream",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "krea",
    name: "Krea",
    headquarters: "US"
  },
  {
    slug: "kt",
    name: "KT",
    headquarters: "KR",
    datacenters: ["KR"]
  },
  {
    slug: "langchain",
    name: "LangChain",
    headquarters: "US"
  },
  {
    slug: "liquid",
    name: "Liquid",
    headquarters: "US"
  },
  {
    slug: "makora",
    name: "Makora",
    headquarters: "US"
  },
  {
    slug: "mancer",
    name: "Mancer 2"
  },
  {
    slug: "mara",
    name: "Mara",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "meta",
    name: "Meta",
    headquarters: "US"
  },
  {
    slug: "minimax",
    name: "Minimax",
    headquarters: "SG",
    datacenters: ["US"]
  },
  {
    slug: "mistral",
    name: "Mistral",
    headquarters: "FR"
  },
  {
    slug: "modal",
    name: "Modal",
    headquarters: "US"
  },
  {
    slug: "modelrun",
    name: "ModelRun",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "modular",
    name: "Modular",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "moonshotai",
    name: "Moonshot AI",
    headquarters: "SG",
    datacenters: ["SG"]
  },
  {
    slug: "morph",
    name: "Morph",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "near-ai",
    name: "Near AI",
    headquarters: "US"
  },
  {
    slug: "nebius",
    name: "Nebius",
    headquarters: "NL"
  },
  {
    slug: "nex-agi",
    name: "Nex AGI",
    headquarters: "CN",
    datacenters: ["SG"]
  },
  {
    slug: "nextbit",
    name: "NextBit",
    headquarters: "ES",
    datacenters: ["ES"]
  },
  {
    slug: "novita",
    name: "Novita",
    headquarters: "CN"
  },
  {
    slug: "nvidia",
    name: "Nvidia",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "ollama",
    name: "Ollama"
  },
  {
    slug: "openai",
    name: "OpenAI",
    headquarters: "US"
  },
  {
    slug: "open-inference",
    name: "OpenInference",
    headquarters: "US"
  },
  {
    slug: "parallel",
    name: "Parallel",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "parasail",
    name: "Parasail",
    headquarters: "US"
  },
  {
    slug: "pareto-inference",
    name: "Pareto Inference",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "pareto-alpha",
    name: "ParetoAlpha",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "particle-ai",
    name: "Particle AI",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "pearl-research",
    name: "Pearl Research",
    headquarters: "IL",
    datacenters: ["US", "DE", "CZ", "ES", "SE", "AU", "IL"]
  },
  {
    slug: "perceptron",
    name: "Perceptron",
    headquarters: "US"
  },
  {
    slug: "perplexity",
    name: "Perplexity",
    headquarters: "US"
  },
  {
    slug: "phala",
    name: "Phala",
    headquarters: "US"
  },
  {
    slug: "poolside",
    name: "Poolside"
  },
  {
    slug: "primalabs",
    name: "PrimaLabs",
    headquarters: "US"
  },
  {
    slug: "primeintellect",
    name: "PrimeIntellect",
    headquarters: "US"
  },
  {
    slug: "quiver",
    name: "Quiver"
  },
  {
    slug: "recraft",
    name: "Recraft",
    headquarters: "GB"
  },
  {
    slug: "recursive",
    name: "Recursive",
    headquarters: "US"
  },
  {
    slug: "reka",
    name: "Reka",
    headquarters: "US"
  },
  {
    slug: "relace",
    name: "Relace",
    headquarters: "US"
  },
  {
    slug: "respan",
    name: "Respan"
  },
  {
    slug: "river",
    name: "River",
    headquarters: "US",
    datacenters: ["FI", "IS"]
  },
  {
    slug: "runway",
    name: "Runway",
    headquarters: "US"
  },
  {
    slug: "sail-research",
    name: "Sail Research",
    headquarters: "US"
  },
  {
    slug: "sakana",
    name: "Sakana AI",
    headquarters: "JP"
  },
  {
    slug: "sambanova",
    name: "SambaNova",
    headquarters: "US"
  },
  {
    slug: "scaledown",
    name: "ScaleDown",
    headquarters: "US"
  },
  {
    slug: "seed",
    name: "Seed",
    headquarters: "SG"
  },
  {
    slug: "siliconflow",
    name: "SiliconFlow",
    headquarters: "SG",
    datacenters: ["US"]
  },
  {
    slug: "sourceful",
    name: "Sourceful",
    headquarters: "GB"
  },
  {
    slug: "speechify",
    name: "Speechify",
    headquarters: "US"
  },
  {
    slug: "stealth",
    name: "Stealth"
  },
  {
    slug: "stepfun",
    name: "StepFun",
    headquarters: "CN",
    datacenters: ["US"]
  },
  {
    slug: "streamlake",
    name: "StreamLake",
    headquarters: "CN"
  },
  {
    slug: "switchpoint",
    name: "Switchpoint",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "tencent",
    name: "Tencent",
    headquarters: "SG",
    datacenters: ["SG"]
  },
  {
    slug: "tenstorrent",
    name: "Tenstorrent",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "thinkingmachines",
    name: "Thinking Machines"
  },
  {
    slug: "together",
    name: "Together",
    headquarters: "US"
  },
  {
    slug: "typesafe",
    name: "TypeSafe",
    headquarters: "US"
  },
  {
    slug: "unbiased",
    name: "Unbiased"
  },
  {
    slug: "upstage",
    name: "Upstage",
    headquarters: "KR"
  },
  {
    slug: "venice",
    name: "Venice",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "voyageai",
    name: "VoyageAI by MongoDB",
    headquarters: "US"
  },
  {
    slug: "wafer",
    name: "Wafer",
    headquarters: "US"
  },
  {
    slug: "xai",
    name: "xAI",
    headquarters: "US"
  },
  {
    slug: "xiaomi",
    name: "Xiaomi",
    headquarters: "CN",
    datacenters: ["SG", "NL"]
  },
  {
    slug: "z-ai",
    name: "Z.AI",
    headquarters: "SG",
    datacenters: ["SG"]
  }
]

export const OPENROUTER_BUILTIN_PROVIDERS: ReadonlyArray<OpenRouterProviderCatalogEntry> = RAW_OPENROUTER_PROVIDERS.map(
  (entry) => new OpenRouterProviderCatalogEntry(entry)
)
