// Built-in snapshot of OpenRouter’s public provider directory (`GET /api/v1/providers`),
// used so provider pickers are populated immediately in every UI (including New connection
// before a connection is saved, and while live `/providers` is loading or unreachable).
// Live `ListOpenRouterProviders` results merge on top of this list.
import { OpenRouterProviderCatalogEntry } from "./openrouterRouting.ts"

interface BuiltinOpenRouterProvider {
  readonly slug: string
  readonly name: string
  readonly privacyPolicyUrl?: string
  readonly termsOfServiceUrl?: string
  readonly statusPageUrl?: string
  readonly headquarters?: string
  readonly datacenters?: ReadonlyArray<string>
}

const RAW_OPENROUTER_PROVIDERS: ReadonlyArray<BuiltinOpenRouterProvider> = [
  {
    slug: "ai21",
    name: "AI21",
    privacyPolicyUrl: "https://www.ai21.com/privacy-policy/",
    termsOfServiceUrl: "https://www.ai21.com/terms-of-service/",
    statusPageUrl: "https://status.ai21.com/",
    headquarters: "IL"
  },
  {
    slug: "aion-labs",
    name: "AionLabs",
    privacyPolicyUrl: "https://www.aionlabs.ai/privacy-policy/",
    termsOfServiceUrl: "https://www.aionlabs.ai/terms/",
    headquarters: "IL"
  },
  {
    slug: "akashml",
    name: "AkashML",
    privacyPolicyUrl: "https://akashml.com/privacy",
    termsOfServiceUrl: "https://akashml.com/terms",
    headquarters: "US"
  },
  {
    slug: "alibaba",
    name: "Alibaba",
    privacyPolicyUrl:
      "https://www.alibabacloud.com/help/en/legal/latest/alibaba-cloud-international-website-privacy-policy",
    termsOfServiceUrl:
      "https://www.alibabacloud.com/help/en/legal/latest/alibaba-cloud-international-website-product-terms-of-service-v-3-8-0",
    statusPageUrl: "https://status.alibabacloud.com/",
    headquarters: "SG",
    datacenters: ["SG", "CN"]
  },
  {
    slug: "amazon-bedrock",
    name: "Amazon Bedrock",
    privacyPolicyUrl: "https://aws.amazon.com/privacy",
    termsOfServiceUrl: "https://aws.amazon.com/service-terms/",
    statusPageUrl: "https://health.aws.amazon.com/health/status",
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
    privacyPolicyUrl: "https://maas-global.oss-ap-southeast-1.aliyuncs.com/Privacy%20Policy%20Legal.pdf",
    termsOfServiceUrl: "https://maas-global.oss-ap-southeast-1.aliyuncs.com/Terms%20of%20Service.pdf",
    headquarters: "SG",
    datacenters: ["SG", "MY"]
  },
  {
    slug: "anthropic",
    name: "Anthropic",
    privacyPolicyUrl: "https://www.anthropic.com/legal/privacy",
    termsOfServiceUrl: "https://www.anthropic.com/legal/commercial-terms",
    statusPageUrl: "https://status.anthropic.com/",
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
    privacyPolicyUrl: "https://www.assemblyai.com/legal/privacy-policy",
    termsOfServiceUrl: "https://www.assemblyai.com/legal/terms-of-service",
    statusPageUrl: "https://status.assemblyai.com/",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "atlas-cloud",
    name: "AtlasCloud",
    privacyPolicyUrl: "https://www.atlascloud.ai/privacy",
    headquarters: "US"
  },
  {
    slug: "avian",
    name: "Avian",
    privacyPolicyUrl: "https://avian.io/privacy",
    termsOfServiceUrl: "https://avian.io/terms",
    headquarters: "US"
  },
  {
    slug: "azure",
    name: "Azure",
    privacyPolicyUrl: "https://www.microsoft.com/licensing/terms/product/PrivacyandSecurityTerms/MCA",
    termsOfServiceUrl: "https://learn.microsoft.com/en-us/legal/ai-code-of-conduct",
    statusPageUrl: "https://status.azure.com/",
    headquarters: "US"
  },
  {
    slug: "baidu",
    name: "Baidu",
    privacyPolicyUrl: "https://intl.cloud.baidu.com/en/doc/Agreements/s/Plr0fi68q-intl-en",
    termsOfServiceUrl: "https://intl.cloud.baidu.com/en/doc/Agreements/s/bmesahnjh-intl-en",
    headquarters: "CN"
  },
  {
    slug: "baseten",
    name: "BaseTen",
    privacyPolicyUrl: "https://www.baseten.co/privacy-policy",
    termsOfServiceUrl: "https://www.baseten.co/terms-and-conditions",
    statusPageUrl: "https://status.baseten.co/",
    headquarters: "US"
  },
  {
    slug: "black-forest-labs",
    name: "Black Forest Labs",
    privacyPolicyUrl: "https://bfl.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://bfl.ai/legal/terms-of-service",
    headquarters: "DE"
  },
  {
    slug: "celeris",
    name: "Celeris",
    privacyPolicyUrl: "https://celeris.ai/privacy",
    termsOfServiceUrl: "https://celeris.ai/terms",
    statusPageUrl: "https://status.celeris.ai/",
    headquarters: "AU",
    datacenters: ["US"]
  },
  {
    slug: "cerebras",
    name: "Cerebras",
    privacyPolicyUrl: "https://www.cerebras.ai/privacy-policy",
    termsOfServiceUrl: "https://www.cerebras.ai/terms-of-service",
    statusPageUrl: "https://status.cerebras.ai/",
    headquarters: "US"
  },
  {
    slug: "chutes",
    name: "Chutes",
    privacyPolicyUrl: "https://chutes.ai/privacy",
    termsOfServiceUrl: "https://chutes.ai/tos",
    headquarters: "US"
  },
  {
    slug: "cirrascale",
    name: "Cirrascale",
    privacyPolicyUrl: "https://www.cirrascale.com/privacy-policy",
    termsOfServiceUrl: "https://www.cirrascale.com/terms-of-service"
  },
  {
    slug: "clarifai",
    name: "Clarifai",
    privacyPolicyUrl: "https://www.clarifai.com/company/privacy-policy",
    termsOfServiceUrl: "https://www.clarifai.com/company/terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "claude-on-aws",
    name: "Claude Platform on AWS",
    privacyPolicyUrl: "https://www.anthropic.com/legal/privacy",
    termsOfServiceUrl: "https://www.anthropic.com/legal/commercial-terms",
    statusPageUrl: "https://status.anthropic.com/",
    headquarters: "US"
  },
  {
    slug: "cloudflare",
    name: "Cloudflare",
    privacyPolicyUrl: "https://developers.cloudflare.com/workers-ai/privacy",
    termsOfServiceUrl: "https://www.cloudflare.com/service-specific-terms-developer-platform/#developer-platform-terms",
    statusPageUrl: "https://www.cloudflarestatus.com/",
    headquarters: "US"
  },
  {
    slug: "cohere",
    name: "Cohere",
    privacyPolicyUrl: "https://cohere.com/privacy",
    termsOfServiceUrl: "https://cohere.com/saas-agreement",
    statusPageUrl: "https://status.cohere.ai/",
    headquarters: "CA"
  },
  {
    slug: "coreweave",
    name: "CoreWeave",
    privacyPolicyUrl: "https://docs.coreweave.com/policies/terms-of-service/privacy-policy",
    termsOfServiceUrl: "https://docs.coreweave.com/policies/terms-of-service",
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
    privacyPolicyUrl: "https://legal.crusoe.ai/open-router#cloud-privacy-policy",
    termsOfServiceUrl: "https://legal.crusoe.ai/open-router#managed-inference-tos-open-router",
    statusPageUrl: "https://status.crusoecloud.com/",
    headquarters: "US"
  },
  {
    slug: "darkbloom",
    name: "Darkbloom",
    privacyPolicyUrl: "https://www.darkbloom.dev/privacy.html",
    termsOfServiceUrl: "https://www.darkbloom.dev/terms.html",
    headquarters: "US"
  },
  {
    slug: "databricks",
    name: "Databricks",
    privacyPolicyUrl: "https://www.databricks.com/legal/privacynotice",
    termsOfServiceUrl: "https://www.databricks.com/terms-of-use",
    statusPageUrl: "https://status.databricks.com/",
    headquarters: "US"
  },
  {
    slug: "decart",
    name: "Decart",
    privacyPolicyUrl: "https://cogito.decart.ai/legal/privacy",
    termsOfServiceUrl: "https://cogito.decart.ai/legal/terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "deepgram",
    name: "Deepgram",
    privacyPolicyUrl: "https://deepgram.com/privacy",
    termsOfServiceUrl: "https://deepgram.com/terms",
    headquarters: "US"
  },
  {
    slug: "deepinfra",
    name: "DeepInfra",
    privacyPolicyUrl: "https://deepinfra.com/privacy",
    termsOfServiceUrl: "https://deepinfra.com/terms",
    statusPageUrl: "https://status.deepinfra.com/",
    headquarters: "US"
  },
  {
    slug: "deepseek",
    name: "DeepSeek",
    privacyPolicyUrl: "https://chat.deepseek.com/downloads/DeepSeek%20Privacy%20Policy.html",
    termsOfServiceUrl: "https://chat.deepseek.com/downloads/DeepSeek%20Terms%20of%20Use.html",
    statusPageUrl: "https://status.deepseek.com/",
    headquarters: "CN"
  },
  {
    slug: "dekallm",
    name: "DekaLLM",
    privacyPolicyUrl: "https://www.cloudeka.id/id/privacy-policy/",
    termsOfServiceUrl: "https://docs.cloudeka.ai/service-portal-ai/end-user-license-agreement",
    headquarters: "ID",
    datacenters: ["ID"]
  },
  {
    slug: "digitalocean",
    name: "DigitalOcean",
    privacyPolicyUrl: "https://www.digitalocean.com/legal/privacy-policy",
    termsOfServiceUrl: "https://www.digitalocean.com/legal/terms-of-service-agreement",
    headquarters: "US"
  },
  {
    slug: "doubleword",
    name: "Doubleword",
    privacyPolicyUrl: "https://doubleword.ai/privacy",
    termsOfServiceUrl: "https://doubleword.ai/terms-of-service",
    statusPageUrl: "https://status.doubleword.ai/",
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
    privacyPolicyUrl: "https://elevenlabs.io/privacy-policy",
    termsOfServiceUrl: "https://elevenlabs.io/terms-of-use",
    statusPageUrl: "https://status.elevenlabs.io/",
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
    privacyPolicyUrl: "https://featherless.ai/privacy",
    termsOfServiceUrl: "https://featherless.ai/terms",
    statusPageUrl: "https://featherless.ai/status",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "fireworks",
    name: "Fireworks",
    privacyPolicyUrl: "https://fireworks.ai/privacy-policy",
    termsOfServiceUrl: "https://fireworks.ai/terms-of-service",
    statusPageUrl: "https://status.fireworks.ai/",
    headquarters: "US"
  },
  {
    slug: "fish-audio",
    name: "Fish Audio",
    privacyPolicyUrl: "https://fish.audio/privacy",
    termsOfServiceUrl: "https://fish.audio/terms",
    headquarters: "US"
  },
  {
    slug: "friendli",
    name: "Friendli",
    privacyPolicyUrl: "https://friendli.ai/privacypolicy",
    termsOfServiceUrl: "https://friendli.ai/terms-of-service",
    statusPageUrl: "https://status.friendli.ai/",
    headquarters: "US"
  },
  {
    slug: "gmicloud",
    name: "GMICloud",
    privacyPolicyUrl: "https://docs.gmicloud.ai/privacy",
    termsOfServiceUrl: "https://www.gmicloud.ai/terms-and-conditions",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "google-vertex",
    name: "Google",
    privacyPolicyUrl: "https://cloud.google.com/terms/cloud-privacy-notice",
    termsOfServiceUrl: "https://cloud.google.com/terms/",
    statusPageUrl: "https://status.cloud.google.com/products/sdXM79fz1FS6ekNpu37K/history",
    headquarters: "US"
  },
  {
    slug: "google-ai-studio",
    name: "Google AI Studio",
    privacyPolicyUrl: "https://cloud.google.com/terms/cloud-privacy-notice",
    termsOfServiceUrl: "https://cloud.google.com/terms/",
    headquarters: "US"
  },
  {
    slug: "groq",
    name: "Groq",
    privacyPolicyUrl: "https://groq.com/privacy-policy/",
    termsOfServiceUrl: "https://groq.com/terms-of-use/",
    statusPageUrl: "https://status.groq.com/",
    headquarters: "US"
  },
  {
    slug: "heygen",
    name: "HeyGen",
    privacyPolicyUrl: "https://www.heygen.com/privacy",
    termsOfServiceUrl: "https://www.heygen.com/terms",
    headquarters: "US"
  },
  {
    slug: "inception",
    name: "Inception",
    privacyPolicyUrl: "https://www.inceptionlabs.ai/terms#privacy-policy",
    termsOfServiceUrl: "https://www.inceptionlabs.ai/terms"
  },
  {
    slug: "inceptron",
    name: "Inceptron",
    privacyPolicyUrl: "https://www.inceptron.io/privacy",
    termsOfServiceUrl: "https://www.inceptron.io/termsofservice",
    headquarters: "SE",
    datacenters: ["FI"]
  },
  {
    slug: "inferact-vllm",
    name: "Inferact vLLM",
    privacyPolicyUrl: "https://inferact.ai/privacy-policy",
    termsOfServiceUrl: "https://inferact.ai/ortoc",
    headquarters: "US",
    datacenters: ["US", "FI"]
  },
  {
    slug: "inference-net",
    name: "InferenceNet",
    privacyPolicyUrl: "https://inference.net/privacy-policy",
    termsOfServiceUrl: "https://inference.net/terms-of-service",
    statusPageUrl: "https://status.inference.net/",
    headquarters: "US"
  },
  {
    slug: "infermatic",
    name: "Infermatic",
    privacyPolicyUrl: "https://infermatic.ai/privacy-policy/",
    termsOfServiceUrl: "https://infermatic.ai/terms-and-conditions/"
  },
  {
    slug: "inflection",
    name: "Inflection",
    privacyPolicyUrl: "https://inflection.ai/privacy-policy",
    termsOfServiceUrl: "https://developers.inflection.ai/tos"
  },
  {
    slug: "io-net",
    name: "Io Net",
    privacyPolicyUrl: "https://io.net/privacy",
    termsOfServiceUrl: "https://io.net/terms",
    statusPageUrl: "https://status.io.net/",
    headquarters: "US"
  },
  {
    slug: "ionstream",
    name: "Ionstream",
    privacyPolicyUrl: "https://ionstream.ai/privacy-policy/",
    termsOfServiceUrl: "https://ionstream.ai/terms-and-conditions/",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "krea",
    name: "Krea",
    privacyPolicyUrl: "https://www.krea.ai/privacy-policy",
    termsOfServiceUrl: "https://www.krea.ai/terms",
    headquarters: "US"
  },
  {
    slug: "kt",
    name: "KT",
    privacyPolicyUrl: "https://tokenfactory.kt.com/terms/privacy",
    termsOfServiceUrl: "https://tokenfactory.kt.com/terms/service",
    headquarters: "KR",
    datacenters: ["KR"]
  },
  {
    slug: "langchain",
    name: "LangChain",
    privacyPolicyUrl: "https://www.langchain.com/privacy-policy",
    termsOfServiceUrl: "https://www.langchain.com/terms-of-service",
    statusPageUrl: "https://status.smith.langchain.com/",
    headquarters: "US"
  },
  {
    slug: "liquid",
    name: "Liquid",
    privacyPolicyUrl: "https://www.liquid.ai/privacy-policy",
    termsOfServiceUrl: "https://www.liquid.ai/terms-conditions",
    headquarters: "US"
  },
  {
    slug: "makora",
    name: "Makora",
    statusPageUrl: "https://status.makora.com/",
    headquarters: "US"
  },
  {
    slug: "mancer",
    name: "Mancer 2",
    privacyPolicyUrl: "https://mancer.tech/privacy",
    termsOfServiceUrl: "https://mancer.tech/terms"
  },
  {
    slug: "mara",
    name: "Mara",
    privacyPolicyUrl: "https://www.mara.com/mara-legals/ai-policies#cloud-pp",
    termsOfServiceUrl: "https://www.mara.com/mara-legals/ai-policies#cloud-toc",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "meta",
    name: "Meta",
    privacyPolicyUrl: "https://www.facebook.com/privacy/policy/",
    termsOfServiceUrl: "https://ai.developer.meta.com/legal/terms-of-service",
    headquarters: "US"
  },
  {
    slug: "minimax",
    name: "Minimax",
    privacyPolicyUrl: "https://www.minimax.io/platform/protocol/privacy-policy",
    termsOfServiceUrl: "https://www.minimax.io/platform/protocol/terms-of-service",
    headquarters: "SG",
    datacenters: ["US"]
  },
  {
    slug: "mistral",
    name: "Mistral",
    privacyPolicyUrl: "https://mistral.ai/terms/#privacy-policy",
    termsOfServiceUrl: "https://mistral.ai/terms/#terms-of-use",
    statusPageUrl: "https://status.mistral.ai/",
    headquarters: "FR"
  },
  {
    slug: "modal",
    name: "Modal",
    privacyPolicyUrl: "https://modal.com/legal/privacy-policy",
    termsOfServiceUrl: "https://modal.com/legal/terms",
    statusPageUrl: "https://status.modal.com/",
    headquarters: "US"
  },
  {
    slug: "modelrun",
    name: "ModelRun",
    privacyPolicyUrl: "https://www.modular.com/legal/privacy",
    termsOfServiceUrl: "https://www.modular.com/legal/terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "modular",
    name: "Modular",
    privacyPolicyUrl: "https://www.runmodelrun.com/privacy-policy.html",
    termsOfServiceUrl: "https://www.runmodelrun.com/TOS.html",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "moonshotai",
    name: "Moonshot AI",
    privacyPolicyUrl: "https://platform.moonshot.ai/docs/agreement/userprivacy",
    termsOfServiceUrl: "https://platform.moonshot.ai/docs/agreement/modeluse",
    headquarters: "SG",
    datacenters: ["SG"]
  },
  {
    slug: "morph",
    name: "Morph",
    privacyPolicyUrl: "https://morphllm.com/privacy",
    termsOfServiceUrl: "https://www.morphllm.com/privacy/tos",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "near-ai",
    name: "Near AI",
    privacyPolicyUrl: "https://near.ai/privacy-policy",
    termsOfServiceUrl: "https://near.ai/terms-of-service",
    headquarters: "US"
  },
  {
    slug: "nebius",
    name: "Nebius",
    privacyPolicyUrl: "https://docs.nebius.com/legal/studio/privacy/",
    termsOfServiceUrl: "https://docs.nebius.com/legal/studio/terms-of-use/",
    headquarters: "NL"
  },
  {
    slug: "nex-agi",
    name: "Nex AGI",
    privacyPolicyUrl: "https://api.nex-agi.cn/privacy-policy",
    headquarters: "CN",
    datacenters: ["SG"]
  },
  {
    slug: "nextbit",
    name: "NextBit",
    privacyPolicyUrl: "https://www.nextbit256.com/docs/privacy-policy",
    termsOfServiceUrl: "https://www.nextbit256.com/docs/terms-of-service",
    headquarters: "ES",
    datacenters: ["ES"]
  },
  {
    slug: "novita",
    name: "Novita",
    privacyPolicyUrl: "https://novita.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://novita.ai/legal/terms-of-service",
    statusPageUrl: "https://status.novita.ai/",
    headquarters: "CN"
  },
  {
    slug: "nvidia",
    name: "Nvidia",
    privacyPolicyUrl: "https://www.nvidia.com/en-us/about-nvidia/privacy-policy/",
    termsOfServiceUrl:
      "https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf",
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
    privacyPolicyUrl: "https://openai.com/policies/privacy-policy/",
    termsOfServiceUrl: "https://openai.com/policies/row-terms-of-use/",
    statusPageUrl: "https://status.openai.com/",
    headquarters: "US"
  },
  {
    slug: "open-inference",
    name: "OpenInference",
    privacyPolicyUrl: "https://www.openinference.ai/privacy",
    termsOfServiceUrl: "https://www.openinference.ai/terms",
    headquarters: "US"
  },
  {
    slug: "parallel",
    name: "Parallel",
    privacyPolicyUrl: "https://parallel.ai/privacy-policy",
    termsOfServiceUrl: "https://parallel.ai/customer-terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "parasail",
    name: "Parasail",
    privacyPolicyUrl: "https://www.parasail.io/legal/privacy-policy",
    termsOfServiceUrl: "https://parasail.io/legal/terms-of-service",
    headquarters: "US"
  },
  {
    slug: "pareto-inference",
    name: "Pareto Inference",
    privacyPolicyUrl: "https://paretoinference.com/privacy",
    termsOfServiceUrl: "https://paretoinference.com/terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "pareto-alpha",
    name: "ParetoAlpha",
    privacyPolicyUrl: "https://paretoalphainference.com/privacy",
    termsOfServiceUrl: "https://paretoalphainference.com/terms",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "particle-ai",
    name: "Particle AI",
    privacyPolicyUrl: "https://particle.ai/privacy/",
    termsOfServiceUrl: "https://particle.ai/terms/",
    statusPageUrl: "https://status.particle.ai/",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "pearl-research",
    name: "Pearl Research",
    privacyPolicyUrl: "https://pearlresearch.ai/legal/privacy",
    termsOfServiceUrl: "https://pearlresearch.ai/legal/terms",
    statusPageUrl: "https://status.pearlresearch.ai/",
    headquarters: "IL",
    datacenters: ["US", "DE", "CZ", "ES", "SE", "AU", "IL"]
  },
  {
    slug: "perceptron",
    name: "Perceptron",
    privacyPolicyUrl: "https://www.perceptron.inc/privacy-policy",
    termsOfServiceUrl: "https://www.perceptron.inc/terms-of-use",
    headquarters: "US"
  },
  {
    slug: "perplexity",
    name: "Perplexity",
    privacyPolicyUrl: "https://www.perplexity.ai/hub/legal/privacy-policy",
    termsOfServiceUrl: "https://www.perplexity.ai/hub/legal/perplexity-api-terms-of-service",
    statusPageUrl: "https://status.perplexity.ai/",
    headquarters: "US"
  },
  {
    slug: "phala",
    name: "Phala",
    privacyPolicyUrl: "https://redpill.ai/privacy",
    termsOfServiceUrl: "https://redpill.ai/terms",
    statusPageUrl: "https://status.phala.network/",
    headquarters: "US"
  },
  {
    slug: "poolside",
    name: "Poolside",
    privacyPolicyUrl: "https://poolside.ai/legal/privacy"
  },
  {
    slug: "primalabs",
    name: "PrimaLabs",
    privacyPolicyUrl: "https://www.primalabs.ai/privacy",
    termsOfServiceUrl: "https://www.primalabs.ai/terms",
    statusPageUrl: "https://status.primalabs.ai/",
    headquarters: "US"
  },
  {
    slug: "primeintellect",
    name: "PrimeIntellect",
    privacyPolicyUrl: "https://www.primeintellect.ai/privacy-policy",
    termsOfServiceUrl: "https://www.primeintellect.ai/terms-of-service",
    headquarters: "US"
  },
  {
    slug: "quiver",
    name: "Quiver"
  },
  {
    slug: "recraft",
    name: "Recraft",
    privacyPolicyUrl: "https://www.recraft.ai/legal/privacy",
    termsOfServiceUrl: "https://www.recraft.ai/legal/developer-terms",
    headquarters: "GB"
  },
  {
    slug: "recursive",
    name: "Recursive",
    privacyPolicyUrl: "https://recursive.com/legal/privacy-policy",
    termsOfServiceUrl: "https://recursive.com/legal/terms-of-use",
    headquarters: "US"
  },
  {
    slug: "reka",
    name: "Reka",
    privacyPolicyUrl: "https://reka.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://reka.ai/legal/terms-of-use",
    headquarters: "US"
  },
  {
    slug: "relace",
    name: "Relace",
    privacyPolicyUrl: "https://relace.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://relace.ai/legal/terms-of-use",
    statusPageUrl: "https://status.relace.ai/",
    headquarters: "US"
  },
  {
    slug: "respan",
    name: "Respan",
    privacyPolicyUrl: "https://respan.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://respan.ai/legal/terms-of-use"
  },
  {
    slug: "river",
    name: "River",
    privacyPolicyUrl: "https://river.ai/privacy-policy",
    termsOfServiceUrl: "https://console.river.ai/terms",
    headquarters: "US",
    datacenters: ["FI", "IS"]
  },
  {
    slug: "runway",
    name: "Runway",
    privacyPolicyUrl: "https://runwayml.com/privacy-policy",
    termsOfServiceUrl: "https://runwayml.com/terms-of-use",
    statusPageUrl: "https://status.runwayml.com/",
    headquarters: "US"
  },
  {
    slug: "sail-research",
    name: "Sail Research",
    privacyPolicyUrl: "https://www.sailresearch.com/privacy",
    termsOfServiceUrl: "https://www.sailresearch.com/terms",
    statusPageUrl: "https://status.sailresearch.com/",
    headquarters: "US"
  },
  {
    slug: "sakana",
    name: "Sakana AI",
    privacyPolicyUrl: "https://console.sakana.ai/privacy-policy",
    termsOfServiceUrl: "https://console.sakana.ai/terms-of-service",
    headquarters: "JP"
  },
  {
    slug: "sambanova",
    name: "SambaNova",
    privacyPolicyUrl: "https://sambanova.ai/privacy-policy",
    termsOfServiceUrl: "https://sambanova.ai/terms-and-conditions",
    statusPageUrl: "https://status.sambanova.ai/",
    headquarters: "US"
  },
  {
    slug: "scaledown",
    name: "ScaleDown",
    privacyPolicyUrl: "https://scaledown.ai/privacy",
    termsOfServiceUrl: "https://scaledown.ai/terms",
    headquarters: "US"
  },
  {
    slug: "seed",
    name: "Seed",
    privacyPolicyUrl: "https://docs.byteplus.com/en/docs/legal/docs-privacy-policy",
    termsOfServiceUrl: "https://docs.byteplus.com/en/docs/legal/docs-terms-of-service",
    headquarters: "SG"
  },
  {
    slug: "siliconflow",
    name: "SiliconFlow",
    privacyPolicyUrl: "https://docs.siliconflow.com/en/legals/privacy-policy",
    termsOfServiceUrl: "https://docs.siliconflow.com/en/legals/terms-of-service",
    headquarters: "SG",
    datacenters: ["US"]
  },
  {
    slug: "sourceful",
    name: "Sourceful",
    privacyPolicyUrl: "https://www.sourceful.com/legal/privacy-policy",
    termsOfServiceUrl: "https://www.sourceful.com/legal/spring-terms-of-use",
    headquarters: "GB"
  },
  {
    slug: "speechify",
    name: "Speechify",
    privacyPolicyUrl: "https://speechify.com/privacy/",
    termsOfServiceUrl: "https://speechify.com/terms/",
    headquarters: "US"
  },
  {
    slug: "stealth",
    name: "Stealth",
    termsOfServiceUrl: "https://openrouter.ai/terms/stealth"
  },
  {
    slug: "stepfun",
    name: "StepFun",
    termsOfServiceUrl: "https://platform.stepfun.ai/docs/en/agreement/userservice",
    headquarters: "CN",
    datacenters: ["US"]
  },
  {
    slug: "streamlake",
    name: "StreamLake",
    privacyPolicyUrl: "https://www.streamlake.ai/document/DOC/mgkci47q13qr66h9i54",
    termsOfServiceUrl: "https://www.streamlake.ai/document/DOC/mgkchnd89grpt1961fw",
    statusPageUrl: "https://status.streamlake.ai/",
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
    privacyPolicyUrl: "https://www.tencentcloud.com/en/document/product/1300/78952",
    termsOfServiceUrl: "https://www.tencentcloud.com/en/document/product/301/78869",
    statusPageUrl: "https://status.tencentcloud.com/",
    headquarters: "SG",
    datacenters: ["SG"]
  },
  {
    slug: "tenstorrent",
    name: "Tenstorrent",
    privacyPolicyUrl: "https://tenstorrent.com/privacy",
    termsOfServiceUrl: "https://console.tenstorrent.com/terms",
    statusPageUrl: "https://status.tenstorrent.com/",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "thinkingmachines",
    name: "Thinking Machines",
    privacyPolicyUrl: "https://thinkingmachines.ai/legal/tml-free-research-api-tier-privacy-notice.pdf",
    termsOfServiceUrl: "https://thinkingmachines.ai/legal/tml-free-research-api-tier-terms-of-service.pdf"
  },
  {
    slug: "together",
    name: "Together",
    privacyPolicyUrl: "https://www.together.ai/privacy",
    termsOfServiceUrl: "https://www.together.ai/terms-of-service",
    statusPageUrl: "https://status.together.ai/",
    headquarters: "US"
  },
  {
    slug: "typesafe",
    name: "TypeSafe",
    privacyPolicyUrl: "https://typesafe.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://typesafe.ai/legal/terms",
    headquarters: "US"
  },
  {
    slug: "unbiased",
    name: "Unbiased",
    privacyPolicyUrl: "https://unbiased.ai/terms/#privacy-policy",
    termsOfServiceUrl: "https://unbiased.ai/terms/"
  },
  {
    slug: "upstage",
    name: "Upstage",
    privacyPolicyUrl: "https://www.upstage.ai/privacy-policy",
    termsOfServiceUrl: "https://www.upstage.ai/terms-of-service",
    headquarters: "KR"
  },
  {
    slug: "venice",
    name: "Venice",
    privacyPolicyUrl: "https://venice.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://venice.ai/legal/tos",
    headquarters: "US",
    datacenters: ["US"]
  },
  {
    slug: "voyageai",
    name: "VoyageAI by MongoDB",
    privacyPolicyUrl: "https://www.voyageai.com/privacy",
    termsOfServiceUrl: "https://www.voyageai.com/tos",
    headquarters: "US"
  },
  {
    slug: "wafer",
    name: "Wafer",
    privacyPolicyUrl: "https://www.wafer.ai/privacy-policy",
    termsOfServiceUrl: "https://www.wafer.ai/terms",
    headquarters: "US"
  },
  {
    slug: "xai",
    name: "xAI",
    privacyPolicyUrl: "https://x.ai/legal/privacy-policy",
    termsOfServiceUrl: "https://x.ai/legal/terms-of-service-enterprise",
    statusPageUrl: "https://status.x.ai/",
    headquarters: "US"
  },
  {
    slug: "xiaomi",
    name: "Xiaomi",
    privacyPolicyUrl: "https://platform.xiaomimimo.com/#/docs/terms/privacy-policy",
    termsOfServiceUrl: "https://platform.xiaomimimo.com/#/docs/terms/user-agreement",
    headquarters: "CN",
    datacenters: ["SG", "NL"]
  },
  {
    slug: "z-ai",
    name: "Z.AI",
    privacyPolicyUrl: "https://chat.z.ai/legal-agreement/privacy-policy",
    termsOfServiceUrl: "https://chat.z.ai/legal-agreement/terms-of-service",
    headquarters: "SG",
    datacenters: ["SG"]
  }
]

export const OPENROUTER_BUILTIN_PROVIDERS: ReadonlyArray<OpenRouterProviderCatalogEntry> = RAW_OPENROUTER_PROVIDERS.map(
  (entry) => new OpenRouterProviderCatalogEntry(entry)
)
