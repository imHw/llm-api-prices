#!/usr/bin/env node
/**
 * build-data.mjs — 自动同步大模型价格，并发现新发布模型。
 *
 * 数据来源：
 *   1. 厂商官方定价页（DeepSeek / 智谱 / Kimi / 通义 / MiniMax）
 *   2. litellm 社区价格库（官方渠道优先）
 *   3. OpenRouter 实时模型列表（补全新发布、尚未进入 litellm 的模型）
 *   4. open.er-api.com 汇率（USD -> CNY）
 *   5. data/overrides.json 仅作兜底，不再覆盖已抓到的实时价格
 *
 * 产物：data/prices.json（人民币 / 百万 tokens）
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const LITELLM_MIRROR_URL =
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const FX_URL = 'https://open.er-api.com/v6/latest/USD';
const M = 1_000_000;

const OFFICIAL_PAGES = {
  deepseek: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
  deepseekFallback: 'https://api-docs.deepseek.com/quick_start/pricing',
  zhipu: 'https://docs.bigmodel.cn/cn/guide/start/pricing',
  moonshot: 'https://platform.kimi.com/docs/pricing/chat',
  moonshotFallback: 'https://www.kimi.com/resources/model-api',
  alibaba: 'https://help.aliyun.com/zh/model-studio/model-pricing',
  minimax: 'https://platform.minimaxi.com/docs/guides/pricing',
};

const round2 = (n) => (n == null || Number.isNaN(n) ? null : Math.round(n * 100) / 100);
const usd2cny = (usdPerM, fx) => (usdPerM == null ? null : round2(usdPerM * fx));
const normId = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

async function fetchWithFallback(urls, { as = 'json', headers = {} } = {}) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'llm-api-prices-bot/3.0', ...headers },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        lastErr = new Error(`GET ${url} -> HTTP ${res.status}`);
        continue;
      }
      return as === 'text' ? await res.text() : await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error(`All endpoints failed: ${urls.join(', ')}`);
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

const VENDORS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    region: 'cn',
    homepage: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
    litellmProviders: ['deepseek'],
    keyPrefixes: ['deepseek/', 'deepseek-'],
    openrouterPrefixes: ['deepseek/'],
  },
  {
    id: 'zhipu',
    name: '智谱',
    region: 'cn',
    homepage: 'https://docs.bigmodel.cn/cn/guide/start/pricing',
    litellmProviders: ['zai'],
    keyPrefixes: ['zai/', 'z-ai/', 'glm-'],
    openrouterPrefixes: ['z-ai/', 'zai/'],
  },
  {
    id: 'moonshot',
    name: '月之暗面',
    region: 'cn',
    homepage: 'https://platform.kimi.com/docs/pricing/chat',
    litellmProviders: ['moonshot'],
    keyPrefixes: ['moonshot/', 'moonshotai/', 'kimi-'],
    openrouterPrefixes: ['moonshotai/', 'moonshot/'],
  },
  {
    id: 'alibaba',
    name: '阿里通义',
    region: 'cn',
    homepage: 'https://help.aliyun.com/zh/model-studio/model-pricing',
    litellmProviders: ['dashscope'],
    keyPrefixes: ['dashscope/qwen', 'qwen/'],
    openrouterPrefixes: ['qwen/'],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    region: 'cn',
    homepage: 'https://platform.minimaxi.com/docs/guides/pricing',
    litellmProviders: ['minimax'],
    keyPrefixes: ['minimax/'],
    openrouterPrefixes: ['minimax/'],
  },
  {
    id: 'xai',
    name: 'xAI',
    region: 'us',
    homepage: 'https://docs.x.ai/docs/models',
    litellmProviders: ['xai'],
    keyPrefixes: ['xai/', 'x-ai/', 'grok-'],
    openrouterPrefixes: ['x-ai/', 'xai/'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    region: 'us',
    homepage: 'https://platform.openai.com/docs/pricing',
    litellmProviders: ['openai'],
    keyPrefixes: ['openai/', 'gpt-', 'o1', 'o3', 'o4', 'chatgpt-'],
    openrouterPrefixes: ['openai/'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    region: 'us',
    homepage: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
    litellmProviders: ['anthropic'],
    keyPrefixes: ['anthropic/', 'claude-'],
    openrouterPrefixes: ['anthropic/'],
  },
  {
    id: 'google',
    name: 'Google',
    region: 'us',
    homepage: 'https://ai.google.dev/gemini-api/docs/pricing',
    litellmProviders: ['gemini', 'vertex_ai-language-models'],
    keyPrefixes: ['gemini/', 'google/', 'gemini-'],
    openrouterPrefixes: ['google/'],
  },
];

function startsWithAny(value, prefixes) {
  const v = value.toLowerCase();
  return prefixes.some((p) => v.startsWith(p.toLowerCase()));
}

function belongsToVendor(rawKey, vendor) {
  const canon = canonicalModelId(rawKey);
  const family = {
    deepseek: /^deepseek-/,
    zhipu: /^glm-/,
    moonshot: /^kimi-/,
    alibaba: /^qwen([0-9]|-)/,
    minimax: /^minimax-/,
    xai: /^grok-/,
    openai: /^(gpt-|o1|o3|o4|chatgpt-)/,
    anthropic: /^claude-/,
    google: /^gemini-/,
  }[vendor.id];
  return family ? family.test(canon) : true;
}

function isIgnoredKey(rawKey) {
  const kl = rawKey.toLowerCase();
  if (kl.startsWith('~') || kl.includes('-latest') || kl.endsWith('-latest')) return true;
  if (kl.startsWith('qwen.')) return true;
  if (kl.includes(':0') || kl.includes(':batch') || kl.includes(':free') || kl.includes(':tee') || kl.includes(':exacto')) return true;
  if (kl.includes('beta') || kl.includes('gv2')) return true;
  if (kl.includes('gemma') || kl.includes('genie') || kl.includes('deep-research')) return true;
  if (kl.includes('chat-latest') || kl.includes('safeguard')) return true;
  if (/(^|[-_/])(flex|priority|ultrafast|spot)([-_/]|$)/.test(kl)) return true;
  if (kl.includes('embedding') || kl.includes('rerank') || kl.includes('moderation')) return true;
  if (kl.includes('tts') || kl.includes('whisper') || kl.includes('transcribe') || kl.includes('realtime') || kl.includes('asr')) return true;
  if (kl.includes('ocr') || kl.includes('-mt-') || kl.includes('qwen-mt') || kl.includes('doc-turbo') || kl.includes('deep-research')) return true;
  if (kl === 'deepseek-chat' || kl.endsWith('/deepseek-chat') || kl === 'deepseek-reasoner' || kl.endsWith('/deepseek-reasoner')) return true;
  if (kl.includes('image') || kl.includes('imagen') || kl.includes('video') || kl.includes('audio')) return true;
  if (kl.includes('computer-use') || kl.includes('robotics') || kl.includes('live')) return true;
  if (kl.includes('nano-banana') || kl.includes('lyria')) return true;
  if (kl.includes('healthcare') || kl.includes('daybreak') || kl.includes('rosalind')) return true;
  if (/(^|[-_/])(law|cyber)([-_/]|$)/.test(kl)) return true;
  if (kl.includes('experimental') || kl.includes('abliterated') || kl.includes('distill')) return true;
  if (kl.includes('internal-model') || kl.includes('customtools')) return true;
  if (kl.startsWith('gpt-3') || kl.includes('gpt-3.5')) return true;
  if (kl.includes('search-preview') || kl.includes('search-api')) return true;
  return false;
}

function canonicalModelId(rawKey) {
  let clean = rawKey
    .toLowerCase()
    .replace(/^~/, '')
    .replace(/:.*$/, '')
    .replace(/^([a-z0-9_.-]+)\//i, '');
  clean = clean.replace(/-latest$/i, '');
  clean = clean.replace(/-\d{4}-\d{2}-\d{2}$/i, '');
  clean = clean.replace(/-\d{8}$/i, '');
  clean = clean.replace(/(\d)-(\d)(?![0-9]*b\b)/g, '$1.$2');
  return clean;
}

function snapshotlessId(id) {
  return id.replace(/-\d{4}$/i, '').replace(/-\d{4}-\d{2}-\d{2}$/i, '');
}

function formatModelName(rawKey, vendorId) {
  let clean = canonicalModelId(rawKey);

  if (vendorId === 'deepseek') {
    if (clean === 'deepseek-chat') return 'DeepSeek V3';
    if (clean === 'deepseek-reasoner' || clean === 'deepseek-r1') return 'DeepSeek R1';
    if (clean === 'deepseek-flash' || clean === 'deepseek-v4.1-flash') return 'DeepSeek V4.1 Flash';
    if (clean === 'deepseek-v4-pro') return 'DeepSeek V4 Pro';
    if (clean === 'deepseek-v4-flash') return 'DeepSeek V4 Flash';
  }

  clean = clean.replace(/(\d+)-(\d+)/g, '$1.$2');

  const tokens = clean.split(/[-_]/).map((t) => {
    const low = t.toLowerCase();
    if (low === 'gpt') return 'GPT';
    if (low === 'glm') return 'GLM';
    if (low === 'claude') return 'Claude';
    if (low === 'gemini') return 'Gemini';
    if (low === 'deepseek') return 'DeepSeek';
    if (low === 'qwen') return 'Qwen';
    if (low === 'kimi') return 'Kimi';
    if (low === 'grok') return 'Grok';
    if (low === 'minimax') return 'MiniMax';
    if (low === 'pro') return 'Pro';
    if (low === 'flash') return 'Flash';
    if (low === 'lite') return 'Lite';
    if (low === 'mini') return 'Mini';
    if (low === 'nano') return 'Nano';
    if (low === 'max') return 'Max';
    if (low === 'plus') return 'Plus';
    if (low === 'turbo') return 'Turbo';
    if (low === 'coder') return 'Coder';
    if (low === 'code') return 'Code';
    if (low === 'sol') return 'Sol';
    if (low === 'luna') return 'Luna';
    if (low === 'terra') return 'Terra';
    if (low === 'astra') return 'Astra';
    if (low === 'opus') return 'Opus';
    if (low === 'sonnet') return 'Sonnet';
    if (low === 'haiku') return 'Haiku';
    if (low === 'fable') return 'Fable';
    if (low === 'mythos') return 'Mythos';
    if (low === 'highspeed') return 'Highspeed';
    if (/^v\d+(\.\d+)?$/i.test(low)) return low.toUpperCase();
    if (/^m\d+(\.\d+)?$/i.test(low)) return 'M' + low.slice(1);
    if (/^k\d+(\.\d+)?$/i.test(low)) return 'K' + low.slice(1);
    if (/^o\d+/i.test(low)) return low;
    if (/^qwen\d+/i.test(low)) return 'Qwen ' + low.slice(4);
    if (/^\d+(\.\d+)*$/.test(t)) return t;
    return t.charAt(0).toUpperCase() + t.slice(1);
  });

  return tokens
    .join(' ')
    .replace(/Flash Lite/i, 'Flash-Lite')
    .replace(/DeepSeek DeepSeek/i, 'DeepSeek')
    .replace(/MiniMax MiniMax/i, 'MiniMax')
    .replace(/^GPT\s+(\d)/, 'GPT-$1')
    .replace(/^GLM\s+(\d)/, 'GLM-$1');
}

function scoreLiteLLMKey(key, vendor) {
  const k = key.toLowerCase();
  const providerHit = vendor.keyPrefixes.some((p) => k.startsWith(p.toLowerCase()));
  if (vendor.id === 'openai' && (k.startsWith('openai/') || (!k.includes('/') && /^(gpt-|o1|o3|o4|chatgpt-)/.test(k)))) return 100;
  if (vendor.id === 'anthropic' && (k.startsWith('anthropic/') || (!k.includes('/') && k.startsWith('claude-')))) return 100;
  if (vendor.id === 'google' && (k.startsWith('gemini/') || k.startsWith('google/') || (!k.includes('/') && k.startsWith('gemini-')))) return 100;
  if (vendor.id === 'google' && k.startsWith('vertex_ai/gemini-')) return 80;
  if (vendor.id === 'deepseek' && (k.startsWith('deepseek/') || k.startsWith('deepseek-'))) return 100;
  if (vendor.id === 'xai' && (k.startsWith('xai/') || k.startsWith('x-ai/'))) return 100;
  if (vendor.id === 'alibaba' && k.startsWith('dashscope/qwen')) return 100;
  if (vendor.id === 'alibaba' && k.startsWith('qwen/')) return 90;
  if (vendor.id === 'zhipu' && (k.startsWith('zai/') || k.startsWith('z-ai/'))) return 100;
  if (vendor.id === 'moonshot' && (k.startsWith('moonshot/') || k.startsWith('moonshotai/'))) return 100;
  if (vendor.id === 'minimax' && k.startsWith('minimax/')) return 100;
  if (providerHit) return 85;
  if (k.includes('azure') || k.includes('together') || k.includes('bedrock') || k.includes('fireworks')) return 20;
  return 40;
}

function litellmCacheCost(entry) {
  if (typeof entry.cache_read_input_token_cost === 'number') return entry.cache_read_input_token_cost;
  if (typeof entry.input_cost_per_token_cache_hit === 'number') return entry.input_cost_per_token_cache_hit;
  return null;
}

function tokenLabel(tokens) {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}k`;
  return `${tokens}`;
}

function rangeLabel(minTokens, maxTokens, isLast) {
  if (minTokens <= 0 && maxTokens != null) return `≤${tokenLabel(maxTokens)} 输入`;
  if (isLast || maxTokens == null) return `>${tokenLabel(minTokens)} 输入`;
  return `${tokenLabel(minTokens)}–${tokenLabel(maxTokens)} 输入`;
}

function extractTieredPricingRows(name, key, entry, fxRate) {
  const tiers = [...entry.tiered_pricing]
    .filter((t) => typeof t.input_cost_per_token === 'number' && typeof t.output_cost_per_token === 'number')
    .sort((a, b) => (a.range?.[0] || 0) - (b.range?.[0] || 0));
  if (!tiers.length) return [];
  return tiers.map((tier, i) => {
    const minTokens = tier.range?.[0] || 0;
    const maxTokens = tier.range?.[1] ?? null;
    const cache = typeof tier.cache_read_input_token_cost === 'number'
      ? tier.cache_read_input_token_cost
      : typeof tier.input_cost_per_token_cache_hit === 'number'
      ? tier.input_cost_per_token_cache_hit
      : null;
    const label = tiers.length === 1 ? null : rangeLabel(minTokens, maxTokens, i === tiers.length - 1);
    return {
      name: label ? `${name} · ${label}` : name,
      cachedInput: usd2cny(cache == null ? null : cache * M, fxRate),
      input: usd2cny(tier.input_cost_per_token * M, fxRate),
      output: usd2cny(tier.output_cost_per_token * M, fxRate),
      kind: 'usd',
      sourceKey: key,
    };
  });
}

function extractLiteLLMRows(name, key, entry, fxRate) {
  if (Array.isArray(entry.tiered_pricing) && entry.tiered_pricing.length) {
    const tiered = extractTieredPricingRows(name, key, entry, fxRate);
    if (tiered.length) return tiered;
  }
  if (typeof entry.input_cost_per_token !== 'number' || typeof entry.output_cost_per_token !== 'number') return [];
  const baseIn = entry.input_cost_per_token * M;
  const baseOut = entry.output_cost_per_token * M;
  const cacheCost = litellmCacheCost(entry);
  const baseCache = cacheCost == null ? null : cacheCost * M;
  const tierMatch = Object.keys(entry).find(
    (k) => /^input_cost_per_token_above_[0-9]+k_tokens$/.test(k)
  );

  if (!tierMatch) {
    return [{
      name,
      cachedInput: usd2cny(baseCache, fxRate),
      input: usd2cny(baseIn, fxRate),
      output: usd2cny(baseOut, fxRate),
      kind: 'usd',
      sourceKey: key,
    }];
  }

  const tierLabel = tierMatch.match(/^input_cost_per_token_above_(.+)_tokens$/)[1];
  const tierIn = entry[tierMatch] * M;
  const tierOut = (entry[`output_cost_per_token_above_${tierLabel}_tokens`] ?? entry.output_cost_per_token) * M;
  const tierCacheRaw =
    entry[`cache_read_input_token_cost_above_${tierLabel}_tokens`] ??
    entry[`input_cost_per_token_cache_hit_above_${tierLabel}_tokens`] ??
    cacheCost;
  const tierCache = typeof tierCacheRaw === 'number' ? tierCacheRaw * M : null;

  return [
    {
      name: `${name} · ≤${tierLabel} 输入`,
      cachedInput: usd2cny(baseCache, fxRate),
      input: usd2cny(baseIn, fxRate),
      output: usd2cny(baseOut, fxRate),
      kind: 'usd',
      sourceKey: key,
    },
    {
      name: `${name} · >${tierLabel} 输入`,
      cachedInput: usd2cny(tierCache, fxRate),
      input: usd2cny(tierIn, fxRate),
      output: usd2cny(tierOut, fxRate),
      kind: 'usd',
      sourceKey: key,
    },
  ];
}

function extractOpenRouterRows(name, model, fxRate) {
  const p = model.pricing || {};
  const prompt = parseFloat(p.prompt);
  const completion = parseFloat(p.completion);
  if (!(prompt > 0) || !(completion > 0)) return [];
  const baseIn = prompt * M;
  const baseOut = completion * M;
  const baseCache = p.input_cache_read != null ? parseFloat(p.input_cache_read) * M : null;

  const overrides = (Array.isArray(p.overrides) ? p.overrides : [])
    .filter((ov) => ov && ov.min_prompt_tokens && parseFloat(ov.prompt) > 0 && parseFloat(ov.completion) > 0)
    .sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);

  if (overrides.length) {
    const rows = [{
      name: `${name} · ≤${tokenLabel(overrides[0].min_prompt_tokens)} 输入`,
      cachedInput: usd2cny(baseCache, fxRate),
      input: usd2cny(baseIn, fxRate),
      output: usd2cny(baseOut, fxRate),
      kind: 'usd',
      sourceKey: model.id,
    }];
    overrides.forEach((ov, i) => {
      const next = overrides[i + 1];
      const label = next
        ? `${tokenLabel(ov.min_prompt_tokens)}–${tokenLabel(next.min_prompt_tokens)} 输入`
        : `>${tokenLabel(ov.min_prompt_tokens)} 输入`;
      rows.push({
        name: `${name} · ${label}`,
        cachedInput: usd2cny(ov.input_cache_read != null ? parseFloat(ov.input_cache_read) * M : null, fxRate),
        input: usd2cny(parseFloat(ov.prompt) * M, fxRate),
        output: usd2cny(parseFloat(ov.completion) * M, fxRate),
        kind: 'usd',
        sourceKey: model.id,
      });
    });
    return rows;
  }

  return [{
    name,
    cachedInput: usd2cny(baseCache, fxRate),
    input: usd2cny(baseIn, fxRate),
    output: usd2cny(baseOut, fxRate),
    kind: 'usd',
    sourceKey: model.id,
  }];
}

function parseDeepSeekOfficial(html, fxRate) {
  const text = htmlToText(html);
  const header = text.match(/(?:MODEL|模型)\s+(.+?)\s+BASE URL/i);
  if (!header) throw new Error('未找到 DeepSeek 模型表头');
  const modelIds = [...header[1].matchAll(/deepseek-[a-z0-9.-]+/gi)].map((m) => m[0].toLowerCase());
  if (!modelIds.length) throw new Error('未解析到 DeepSeek 模型名');

  const cny = /空闲时段|高峰时段/.test(text);
  const money = cny ? '[0-9.]+元' : '\\$[0-9.]+';
  const grab = (label, offWord, peakWord) => {
    const re = new RegExp(`${label}\\s+${offWord}\\s+((?:${money}\\s*){${modelIds.length}})${peakWord}\\s+((?:${money}\\s*){${modelIds.length}})`, 'i');
    const m = text.match(re);
    if (!m) throw new Error(`未解析到 DeepSeek ${label}`);
    const nums = (s) => [...s.matchAll(/[0-9.]+/g)].map((x) => parseFloat(x[0]));
    return { offpeak: nums(m[1]), peak: nums(m[2]) };
  };

  const cache = cny
    ? grab('百万tokens输入\\s*（缓存命中）', '空闲时段', '高峰时段')
    : grab('1M INPUT TOKENS \\(CACHE HIT\\)', 'OFF-PEAK', 'PEAK');
  const input = cny
    ? grab('百万tokens输入\\s*（缓存未命中）', '空闲时段', '高峰时段')
    : grab('1M INPUT TOKENS \\(CACHE MISS\\)', 'OFF-PEAK', 'PEAK');
  const output = cny
    ? grab('百万tokens输出', '空闲时段', '高峰时段')
    : grab('1M OUTPUT TOKENS', 'OFF-PEAK', 'PEAK');

  const toBoard = (n) => (cny ? round2(n) : usd2cny(n, fxRate));
  const rows = [];
  modelIds.forEach((id, i) => {
    const name = formatModelName(id, 'deepseek');
    rows.push({
      name: `${name} · 低峰`,
      kind: 'offpeak',
      cachedInput: toBoard(cache.offpeak[i]),
      input: toBoard(input.offpeak[i]),
      output: toBoard(output.offpeak[i]),
      sourceKey: id,
      official: true,
    });
    rows.push({
      name: `${name} · 高峰`,
      kind: 'peak',
      cachedInput: toBoard(cache.peak[i]),
      input: toBoard(input.peak[i]),
      output: toBoard(output.peak[i]),
      sourceKey: id,
      official: true,
    });
  });
  return rows;
}

function parsePriceCell(value) {
  if (value == null) return null;
  if (value === '免费') return 0;
  if (value === '不支持' || value === '限时免费') return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function zhipuTierLabel(segment) {
  const input = segment.match(/输入(?:长度)?\s*(\[[^\])]+[)\]]|≥\s*[0-9]+K)/);
  const output = segment.match(/输出\s*(\[[^\])]+[)\]]|≥\s*[0-9.]+K)/);
  const parts = [];
  if (input) {
    const raw = input[1].replace(/\s+/g, '');
    if (raw.startsWith('[0,')) parts.push(`<${raw.match(/([0-9]+K)/)[1].toLowerCase()} 输入`);
    else if (raw.startsWith('≥')) parts.push(`≥${raw.replace('≥', '').toLowerCase()} 输入`);
    else parts.push(`${raw} 输入`);
  }
  if (output) {
    const raw = output[1].replace(/\s+/g, '');
    if (raw.startsWith('[0,')) parts.push(`输出<${raw.match(/([0-9.]+K)/)[1].toLowerCase()}`);
    else if (raw.startsWith('≥')) parts.push(`输出≥${raw.replace('≥', '').toLowerCase()}`);
  }
  return parts.join(' · ') || null;
}

function parseZhipuOfficial(html) {
  const text = htmlToText(html);
  const catalog = new Map();
  const re = /(GLM-[A-Za-z0-9.-]+)([^G]*?)(免费|[0-9.]+)\s+(免费|[0-9.]+)\s+(?:限时免费|[0-9.]+|不支持)\s+(免费|[0-9.]+|不支持)/g;
  let m;
  while ((m = re.exec(text))) {
    const rawName = m[1];
    if (/ocr|image|tts|asr|voice|realtime|embedding|rerank|assistant|z1/i.test(rawName)) continue;
    const input = parsePriceCell(m[3]);
    const output = parsePriceCell(m[4]);
    const cached = parsePriceCell(m[5]);
    if (input == null || output == null || input < 0 || output < 0) continue;
    const id = normId(rawName);
    const label = zhipuTierLabel(m[2] || '');
    if (!catalog.has(id)) {
      catalog.set(id, {
        id,
        name: formatModelName(rawName, 'zhipu'),
        kind: 'cny',
        official: true,
        tiers: [],
      });
    }
    const entry = catalog.get(id);
    const tierKey = label || '';
    if (entry.tiers.some((t) => (t.label || '') === tierKey)) continue;
    entry.tiers.push({ label, cachedInput: cached, input, output });
  }
  if (!catalog.size) throw new Error('未解析到智谱官方价格');
  return catalog;
}

function parseKimiOfficial(raw) {
  const catalog = new Map();
  const re = /children:`(kimi-[a-z0-9.-]+)`\}\),`¥([0-9.]+) \/ MTok`,`¥([0-9.]+) \/ MTok`,`¥([0-9.]+) \/ MTok`/g;
  let m;
  while ((m = re.exec(raw))) {
    const id = m[1].toLowerCase();
    catalog.set(normId(id), {
      id: normId(id),
      name: formatModelName(id, 'moonshot'),
      input: parseFloat(m[2]),
      output: parseFloat(m[3]),
      cachedInput: parseFloat(m[4]),
      kind: 'cny',
      official: true,
    });
  }
  if (!catalog.size) {
    const text = htmlToText(raw);
    const re2 = /(kimi-k[0-9a-z.-]+)\s+¥([0-9.]+)\s+¥([0-9.]+)\s+¥([0-9.]+)/gi;
    while ((m = re2.exec(text))) {
      const id = m[1].toLowerCase();
      catalog.set(normId(id), {
        id: normId(id),
        name: formatModelName(id, 'moonshot'),
        input: parseFloat(m[2]),
        output: parseFloat(m[3]),
        cachedInput: parseFloat(m[4]),
        kind: 'cny',
        official: true,
      });
    }
  }
  if (!catalog.size) throw new Error('未解析到 Kimi 官方价格');
  return catalog;
}

function parseAlibabaOfficial(html) {
  const text = htmlToText(html);
  const marker = '华北 2（北京） 模型 ID';
  const start = text.indexOf(marker);
  if (start < 0) throw new Error('未找到通义北京价目表');
  let section = text.slice(start, start + 60000);
  section = section.replace(/当前能力等同于\s+[a-z0-9._-]+/gi, ' ');
  const catalog = new Map();
  const idRe = /qwen[a-z0-9._-]+/gi;
  const hits = [...section.matchAll(idRe)];
  for (let i = 0; i < hits.length; i++) {
    const raw = hits[i][0].toLowerCase();
    if (/preview|latest/.test(raw) || /-\d{4}/.test(raw) || /-\d{2}-\d{2}$/.test(raw)) continue;
    if (/tts|asr|ocr|audio|realtime|omni|(^|-)mt(-|$)|doc-|research|speech/.test(raw)) continue;
    const id = normId(raw);
    if (catalog.has(id)) continue;
    const from = hits[i].index + hits[i][0].length;
    const to = i + 1 < hits.length ? hits[i + 1].index : Math.min(section.length, from + 500);
    const segment = section.slice(from, to);
    const tiers = [];
    const tierRe = /(0<Token≤[0-9]+[KM]|[0-9]+[KM]<Token≤[0-9]+[KM])\s+(?:原价\s+)?([0-9.]+)\s*元(?:\s*（[^）]*）)?\s+(?:原价\s+)?([0-9.]+)\s*元/gi;
    let tm;
    while ((tm = tierRe.exec(segment))) {
      const bound = tm[1];
      const input = parseFloat(tm[2]);
      const output = parseFloat(tm[3]);
      if (!(input > 0) || !(output > 0)) continue;
      let label = null;
      const first = bound.match(/^0<Token≤([0-9]+)([KM])$/i);
      const mid = bound.match(/^([0-9]+)([KM])<Token≤([0-9]+)([KM])$/i);
      if (first) label = `≤${first[1]}${first[2].toLowerCase()} 输入`;
      else if (mid) {
        const upper = `${mid[3]}${mid[4].toLowerCase()}`;
        label = upper === '1m' ? `>${mid[1]}${mid[2].toLowerCase()} 输入` : `${mid[1]}${mid[2].toLowerCase()}–${upper} 输入`;
      }
      if (tiers.some((t) => t.label === label)) continue;
      tiers.push({ label, cachedInput: null, input, output });
    }
    if (!tiers.length) {
      const flat = segment.match(/(?:原价\s+)?([0-9.]+)\s*元(?:\s*（[^）]*）)?\s+(?:原价\s+)?([0-9.]+)\s*元/);
      if (!flat) continue;
      const input = parseFloat(flat[1]);
      const output = parseFloat(flat[2]);
      if (!(input > 0) || !(output > 0)) continue;
      tiers.push({ label: null, cachedInput: null, input, output });
    }
    if (tiers.length === 1) tiers[0].label = null;
    catalog.set(id, {
      id,
      name: formatModelName(raw, 'alibaba'),
      kind: 'cny',
      official: true,
      tiers,
    });
  }
  if (!catalog.size) throw new Error('未解析到通义官方价格');
  return catalog;
}

function parseMiniMaxOfficial(html) {
  const text = htmlToText(html);
  const start = text.indexOf('官方模型');
  const chunk = start >= 0 ? text.slice(start, start + 1200) : text;
  const catalog = new Map();
  const re = /(MiniMax-[A-Za-z0-9.-]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/g;
  let m;
  while ((m = re.exec(chunk))) {
    const raw = m[1];
    if (/internal|image|video|speech|hailuo/i.test(raw)) continue;
    catalog.set(normId(raw), {
      id: normId(raw),
      name: formatModelName(raw, 'minimax'),
      input: parseFloat(m[2]),
      output: parseFloat(m[3]),
      cachedInput: parseFloat(m[4]),
      kind: 'cny',
      official: true,
    });
  }
  if (!catalog.size) throw new Error('未解析到 MiniMax 官方价格');
  return catalog;
}

function collectVendorModels(vendor, litellm, orModels, fxRate, warnings) {
  const chosen = new Map();

  for (const [key, entry] of Object.entries(litellm)) {
    if (!entry || typeof entry !== 'object') continue;
    const hasFlat = typeof entry.input_cost_per_token === 'number' && typeof entry.output_cost_per_token === 'number';
    const hasTiered = Array.isArray(entry.tiered_pricing) && entry.tiered_pricing.some(
      (t) => typeof t?.input_cost_per_token === 'number' && typeof t?.output_cost_per_token === 'number'
    );
    if (!hasFlat && !hasTiered) continue;
    if (hasFlat && (entry.input_cost_per_token <= 0 || entry.output_cost_per_token <= 0) && !hasTiered) continue;
    if (entry.mode && entry.mode !== 'chat') continue;
    if (entry.deprecation_date && new Date(entry.deprecation_date) < new Date()) continue;
    if (isIgnoredKey(key)) continue;
    if (!belongsToVendor(key, vendor)) continue;

    const providerOk = vendor.litellmProviders.includes(entry.litellm_provider);
    const prefixOk = startsWithAny(key, vendor.keyPrefixes);
    if (!providerOk && !prefixOk) continue;
    if (scoreLiteLLMKey(key, vendor) < 80) continue;

    const canon = snapshotlessId(canonicalModelId(key));
    const score = scoreLiteLLMKey(key, vendor) - (canonicalModelId(key) !== canon ? 5 : 0);
    const prev = chosen.get(canon);
    if (!prev || score > prev.score) {
      chosen.set(canon, { score, key, entry, source: 'litellm' });
    }
  }

  for (const model of orModels) {
    const id = model.id || '';
    if (!startsWithAny(id.replace(/^~/, ''), vendor.openrouterPrefixes)) continue;
    if (isIgnoredKey(id) || !belongsToVendor(id, vendor)) continue;
    const canon = snapshotlessId(canonicalModelId(id));
    if (chosen.has(canon)) continue;
    const prompt = parseFloat(model.pricing?.prompt);
    const completion = parseFloat(model.pricing?.completion);
    if (!(prompt > 0) || !(completion > 0)) continue;
    chosen.set(canon, { score: 70, key: id, model, source: 'openrouter' });
  }

  const previewBases = new Set(
    [...chosen.keys()].filter((id) => !id.includes('preview')).map((id) => id.replace(/-preview.*$/, ''))
  );
  for (const id of [...chosen.keys()]) {
    if (id.includes('preview') && previewBases.has(id.replace(/-preview.*$/, ''))) chosen.delete(id);
  }

  const rows = [];
  for (const [canon, hit] of chosen.entries()) {
    const name = formatModelName(canon, vendor.id);
    const extracted =
      hit.source === 'litellm'
        ? extractLiteLLMRows(name, hit.key, hit.entry, fxRate)
        : extractOpenRouterRows(name, hit.model, fxRate);
    if (!extracted.length) {
      warnings.push(`[${vendor.name}] 未能解析价格: ${hit.key}`);
      continue;
    }
    rows.push(...extracted.map((r) => ({ ...r, canon })));
  }
  return rows;
}

function officialDisplayRows(official) {
  const tiers = official.tiers?.length
    ? official.tiers
    : [{ label: null, cachedInput: official.cachedInput ?? null, input: official.input, output: official.output }];
  return tiers.map((tier) => ({
    name: tier.label ? `${official.name} · ${tier.label}` : official.name,
    cachedInput: tier.cachedInput ?? null,
    input: tier.input,
    output: tier.output,
    kind: official.kind || 'cny',
    sourceKey: official.id,
    canon: official.id,
    official: true,
  }));
}

function overlayOfficialCny(vendor, rows, catalog) {
  if (!catalog || !catalog.size) return rows;
  const used = new Set();
  const next = [];
  const seenCanon = new Set();
  for (const row of rows) {
    const id = normId(row.canon || row.name.split(' · ')[0]);
    const official = catalog.get(id) || catalog.get(normId(row.name.split(' · ')[0]));
    if (!official) {
      next.push(row);
      continue;
    }
    if (seenCanon.has(official.id)) continue;
    seenCanon.add(official.id);
    used.add(official.id);
    next.push(...officialDisplayRows(official));
  }

  for (const official of catalog.values()) {
    if (used.has(official.id)) continue;
    if (/tts|asr|ocr|audio|realtime|omni| mt|doc |research|speech|latest/i.test(official.name)) continue;
    next.push(...officialDisplayRows(official));
  }
  return next;
}

function sortModels(models) {
  const deduped = [];
  const seen = new Set();
  for (const m of models) {
    const key = `${m.name}|${m.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(m);
  }
  return [...deduped].sort((a, b) => {
    const aOfficial = a.official ? 0 : 1;
    const bOfficial = b.official ? 0 : 1;
    if (aOfficial !== bOfficial) return aOfficial - bOfficial;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

async function loadOfficialCatalogs(fxRate, warnings) {
  const catalogs = {};
  const jobs = [
    ['deepseek', [OFFICIAL_PAGES.deepseek, OFFICIAL_PAGES.deepseekFallback], (html) => parseDeepSeekOfficial(html, fxRate)],
    ['zhipu', [OFFICIAL_PAGES.zhipu], parseZhipuOfficial],
    ['moonshot', [OFFICIAL_PAGES.moonshot, OFFICIAL_PAGES.moonshotFallback], parseKimiOfficial],
    ['alibaba', [OFFICIAL_PAGES.alibaba], parseAlibabaOfficial],
    ['minimax', [OFFICIAL_PAGES.minimax], parseMiniMaxOfficial],
  ];

  await Promise.all(jobs.map(async ([id, urls, parser]) => {
    try {
      const html = await fetchWithFallback(urls, { as: 'text' });
      catalogs[id] = parser(html);
      const size = Array.isArray(catalogs[id]) ? catalogs[id].length : catalogs[id].size;
      console.log(`  ✓ 官方定价 ${id}: ${size} 条`);
    } catch (e) {
      warnings.push(`官方定价页拉取/解析失败 [${id}]: ${e.message}`);
      catalogs[id] = id === 'deepseek' ? [] : new Map();
    }
  }));
  return catalogs;
}

async function main() {
  const warnings = [];
  console.log('· 拉取多源模型价格库…');

  const [litellm, openrouterData, fxData] = await Promise.all([
    fetchWithFallback([LITELLM_URL, LITELLM_MIRROR_URL]).catch((e) => {
      warnings.push(`litellm 价格库拉取失败: ${e.message}`);
      return {};
    }),
    fetchWithFallback([OPENROUTER_URL]).catch((e) => {
      warnings.push(`OpenRouter 价格库拉取失败: ${e.message}`);
      return { data: [] };
    }),
    fetchWithFallback([FX_URL]).catch((e) => {
      warnings.push(`汇率拉取失败，将尝试沿用旧值: ${e.message}`);
      return null;
    }),
  ]);

  if (!Object.keys(litellm).length && !(openrouterData?.data || []).length) {
    throw new Error('LiteLLM 与 OpenRouter 均拉取失败，拒绝写入空数据');
  }

  let fx = null;
  if (fxData && fxData.rates && fxData.rates.CNY) {
    fx = { rate: fxData.rates.CNY, updatedAt: fxData.time_last_update_utc };
  } else {
    try {
      const prev = JSON.parse(readFileSync(join(ROOT, 'data/prices.json'), 'utf8'));
      fx = prev.fx;
      warnings.push(`已沿用历史汇率 USD->CNY = ${fx.rate}`);
    } catch {
      fx = { rate: 6.7255, updatedAt: new Date().toUTCString() };
    }
  }
  console.log(`  USD -> CNY = ${fx.rate}`);

  const orModels = openrouterData?.data || [];
  console.log(`  已载入 LiteLLM (${Object.keys(litellm).length} 条) + OpenRouter (${orModels.length} 条)`);

  console.log('· 拉取厂商官方定价页…');
  const official = await loadOfficialCatalogs(fx.rate, warnings);

  const autoVendors = [];
  for (const vendor of VENDORS) {
    let models = collectVendorModels(vendor, litellm, orModels, fx.rate, warnings);

    if (vendor.id === 'deepseek' && official.deepseek?.length) {
      const officialNames = new Set(official.deepseek.map((r) => r.name.split(' · ')[0]));
      models = [
        ...official.deepseek,
        ...models.filter((m) => {
          const root = m.name.split(' · ')[0];
          if (officialNames.has(root)) return false;
          if (/v4 flash|deepseek flash|deepseek pro|deepseek chat/i.test(root)) return false;
          return true;
        }),
      ];
    } else if (official[vendor.id]) {
      models = overlayOfficialCny(vendor, models, official[vendor.id]);
    }

    autoVendors.push({
      id: vendor.id,
      name: vendor.name,
      region: vendor.region,
      homepage: vendor.homepage,
      models: sortModels(models),
    });
    console.log(`  ✓ [${vendor.name}] ${models.length} 个价格条目`);
  }

  const overridesPath = join(ROOT, 'data/overrides.json');
  let overrides = { vendors: [] };
  try {
    overrides = JSON.parse(readFileSync(overridesPath, 'utf8'));
  } catch (e) {
    warnings.push(`overrides.json 读取失败: ${e.message}`);
  }

  const finalVendorsMap = new Map(autoVendors.map((v) => [v.id, { ...v, models: [...v.models] }]));
  for (const ov of overrides.vendors || []) {
    const existing = finalVendorsMap.get(ov.id);
    const converted = (ov.models || []).map((m) => ({
      name: m.name,
      kind: m.kind,
      cachedInput: m.kind === 'usd' ? usd2cny(m.cachedInput, fx.rate) : m.cachedInput,
      input: m.kind === 'usd' ? usd2cny(m.input, fx.rate) : m.input,
      output: m.kind === 'usd' ? usd2cny(m.output, fx.rate) : m.output,
    }));
    if (!existing) {
      finalVendorsMap.set(ov.id, {
        id: ov.id,
        name: ov.name,
        region: ov.region,
        homepage: ov.homepage,
        models: converted,
      });
      continue;
    }
    const existingIds = new Set(existing.models.map((m) => normId(m.name.split(' · ')[0])));
    for (const m of converted) {
      if (!existingIds.has(normId(m.name.split(' · ')[0]))) existing.models.push(m);
    }
  }

  const order = ['deepseek', 'zhipu', 'moonshot', 'alibaba', 'minimax', 'xai', 'openai', 'anthropic', 'google'];
  const vendors = order.map((id) => finalVendorsMap.get(id)).filter(Boolean);
  for (const v of finalVendorsMap.values()) {
    if (!vendors.includes(v)) vendors.push(v);
  }

  const out = {
    updatedAt: new Date().toISOString(),
    fx,
    unit: 'CNY / 1M tokens',
    sources: [
      { name: '各厂商官方定价页', url: '' },
      { name: 'litellm 社区价格库', url: 'https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json' },
      { name: 'OpenRouter 实时价格', url: 'https://openrouter.ai/models' },
      { name: 'open.er-api.com 汇率', url: 'https://open.er-api.com' },
    ],
    warnings,
    vendors,
  };

  mkdirSync(join(ROOT, 'data'), { recursive: true });
  writeFileSync(join(ROOT, 'data/prices.json'), JSON.stringify(out, null, 2) + '\n');

  const totalEntries = vendors.reduce((s, v) => s + v.models.length, 0);
  console.log(`\n✔ data/prices.json 已成功构建：${vendors.length} 家厂商，${totalEntries} 个价格条目`);
  for (const w of warnings) console.warn(`  ⚠ ${w}`);
}

main().catch((e) => {
  console.error(`✘ 构建失败：${e.message}`);
  process.exit(1);
});
