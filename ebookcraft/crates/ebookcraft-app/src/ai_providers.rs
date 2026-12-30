//! AI provider presets mirrored from UV Reader's `packages/reader/src/ai-providers.js`.
//!
//! Keep ids, endpoints, model lists and thinking capabilities in sync with UV
//! Reader so both apps offer the same service/model choices.

pub(crate) struct AiProviderCategory {
    pub id: &'static str,
    pub label: &'static str,
}

pub(crate) struct AiProvider {
    pub id: &'static str,
    pub label: &'static str,
    pub category: &'static str,
    pub needs_key: bool,
    pub base: &'static str,
    pub model: &'static str,
    pub models: &'static [&'static str],
    pub api_key_url: &'static str,
    pub description: &'static str,
    pub recommended: bool,
    pub supports_thinking: bool,
    /// DeepSeek needs `compat.thinkingFormat = "deepseek"` to honor thinking off.
    pub deepseek_compat: bool,
}

pub(crate) const AI_PROVIDER_CATEGORIES: &[AiProviderCategory] = &[
    AiProviderCategory {
        id: "china",
        label: "国产模型",
    },
    AiProviderCategory {
        id: "aggregator",
        label: "聚合服务",
    },
    AiProviderCategory {
        id: "international",
        label: "国际服务",
    },
    AiProviderCategory {
        id: "local",
        label: "本地模型",
    },
    AiProviderCategory {
        id: "advanced",
        label: "高级",
    },
];

pub(crate) const AI_PROVIDERS: &[AiProvider] = &[
    AiProvider {
        id: "deepseek",
        label: "DeepSeek",
        category: "china",
        needs_key: true,
        base: "https://api.deepseek.com",
        model: "deepseek-v4-flash",
        models: &["deepseek-v4-flash", "deepseek-v4-pro"],
        api_key_url: "https://platform.deepseek.com/api_keys",
        description: "DeepSeek 官方接口，中文阅读推荐。",
        recommended: true,
        supports_thinking: true,
        deepseek_compat: true,
    },
    AiProvider {
        id: "kimi",
        label: "Kimi（Moonshot）",
        category: "china",
        needs_key: true,
        base: "https://api.moonshot.cn/v1",
        model: "kimi-k2.6",
        models: &["kimi-k2.6"],
        api_key_url: "https://platform.moonshot.cn/console/api-keys",
        description: "月之暗面 Kimi 官方接口。",
        recommended: true,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "qwen",
        label: "通义千问（阿里百炼）",
        category: "china",
        needs_key: true,
        base: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        models: &["qwen-plus", "qwen-max", "qwen-turbo"],
        api_key_url: "https://bailian.console.aliyun.com/?tab=model#/api-key",
        description: "阿里云百炼 OpenAI 兼容接口。",
        recommended: true,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "zhipu",
        label: "智谱 GLM",
        category: "china",
        needs_key: true,
        base: "https://open.bigmodel.cn/api/paas/v4",
        model: "glm-5.3",
        models: &["glm-5.3"],
        api_key_url: "https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys",
        description: "智谱 AI 开放平台官方接口。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "opencode-go",
        label: "OpenCode Go",
        category: "aggregator",
        needs_key: true,
        base: "https://opencode.ai/inference/go/openai/v1",
        model: "deepseek-v4.1-flash",
        models: &[
            "deepseek-v4.1-flash",
            "deepseek-v4-pro",
            "kimi-k3.1-pro",
            "glm-5.3-flash",
            "qwen3.8-flash",
            "claude-haiku-5-5",
            "gpt-6-luna",
            "gemini-4-argon",
            "grok-4.7",
        ],
        api_key_url: "https://opencode.ai/console",
        description: "OpenCode Go 订阅服务，一个密钥即可使用 DeepSeek、Kimi、Claude、GPT、Gemini 等模型。",
        recommended: false,
        supports_thinking: true,
        deepseek_compat: false,
    },
    AiProvider {
        id: "openrouter",
        label: "OpenRouter",
        category: "aggregator",
        needs_key: true,
        base: "https://openrouter.ai/api/v1",
        model: "deepseek/deepseek-chat",
        models: &[
            "deepseek/deepseek-chat",
            "openai/gpt-4.1-mini",
            "google/gemini-2.5-flash",
        ],
        api_key_url: "https://openrouter.ai/settings/keys",
        description: "国际多模型聚合服务。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "openai",
        label: "OpenAI",
        category: "international",
        needs_key: true,
        base: "https://api.openai.com/v1",
        model: "gpt-4.1-mini",
        models: &["gpt-4.1-mini", "gpt-4.1"],
        api_key_url: "https://platform.openai.com/api-keys",
        description: "OpenAI 官方接口。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "gemini",
        label: "Gemini",
        category: "international",
        needs_key: true,
        base: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-3.8-flash",
        models: &[
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
            "gemini-4-argon",
        ],
        api_key_url: "https://aistudio.google.com/app/apikey",
        description: "Google Gemini 官方 OpenAI 兼容接口。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "ollama",
        label: "Ollama",
        category: "local",
        needs_key: false,
        base: "http://localhost:11434/v1",
        model: "qwen3:8b",
        models: &["qwen3:8b", "qwen3:4b", "deepseek-r1:8b"],
        api_key_url: "",
        description: "在本机运行模型，默认端口 11434。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "lmstudio",
        label: "LM Studio",
        category: "local",
        needs_key: false,
        base: "http://localhost:1234/v1",
        model: "",
        models: &[],
        api_key_url: "",
        description: "在本机运行模型，默认端口 1234。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
    AiProvider {
        id: "custom",
        label: "自定义 OpenAI 兼容接口",
        category: "advanced",
        needs_key: false,
        base: "",
        model: "",
        models: &[],
        api_key_url: "",
        description: "填写自己的 Base URL、模型名称和可选密钥。",
        recommended: false,
        supports_thinking: false,
        deepseek_compat: false,
    },
];

pub(crate) fn ai_provider(id: &str) -> Option<&'static AiProvider> {
    AI_PROVIDERS.iter().find(|provider| provider.id == id)
}

pub(crate) fn providers_in_category(category: &str) -> impl Iterator<Item = &'static AiProvider> {
    AI_PROVIDERS
        .iter()
        .filter(move |provider| provider.category == category)
}

pub(crate) fn normalize_ai_base(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_presets_match_uvreader_services_and_defaults() {
        assert_eq!(AI_PROVIDERS.len(), 11);
        assert_eq!(AI_PROVIDER_CATEGORIES.len(), 5);
        let opencode = ai_provider("opencode-go").unwrap();
        assert_eq!(opencode.label, "OpenCode Go");
        assert_eq!(opencode.base, "https://opencode.ai/inference/go/openai/v1");
        assert_eq!(opencode.model, "deepseek-v4.1-flash");
        assert!(opencode.models.contains(&"gpt-6-luna"));
        assert!(opencode.supports_thinking);
        let deepseek = ai_provider("deepseek").unwrap();
        assert_eq!(deepseek.base, "https://api.deepseek.com");
        assert!(deepseek.needs_key);
        assert!(deepseek.deepseek_compat);
        assert!(!ai_provider("ollama").unwrap().needs_key);
        assert!(ai_provider("missing").is_none());
        assert_eq!(
            providers_in_category("local")
                .map(|p| p.id)
                .collect::<Vec<_>>(),
            vec!["ollama", "lmstudio"]
        );
        assert_eq!(
            providers_in_category("china")
                .map(|p| p.id)
                .collect::<Vec<_>>(),
            vec!["deepseek", "kimi", "qwen", "zhipu"]
        );
    }

    #[test]
    fn base_urls_are_trimmed_like_uvreader() {
        assert_eq!(
            normalize_ai_base("  https://opencode.ai/zen/go/v1/// "),
            "https://opencode.ai/zen/go/v1"
        );
        assert_eq!(normalize_ai_base(""), "");
    }
}
