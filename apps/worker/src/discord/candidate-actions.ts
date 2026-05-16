export const DISCORD_REPLY_DISCLAIMER =
  '⚠️ 本資訊僅供研究與模擬用途，不構成投資建議。';

export interface CandidateRejectOption {
  label: string;
  value: string;
  description: string;
}

export const CANDIDATE_REJECT_OPTIONS: CandidateRejectOption[] = [
  {
    label: '太早了',
    value: 'too_early',
    description: '題材尚未成熟，先觀察',
  },
  {
    label: '不夠相關',
    value: 'not_relevant',
    description: '與目前追蹤方向關聯不足',
  },
  {
    label: '已反映',
    value: 'already_priced_in',
    description: '利多已被市場消化',
  },
  {
    label: '流動性低',
    value: 'low_liquidity',
    description: '成交量或深度不足',
  },
  {
    label: '主題重複',
    value: 'theme_duplicate',
    description: '同主題曝險已足夠',
  },
  {
    label: '信心不足',
    value: 'no_confidence',
    description: '整體證據不足以採納',
  },
];

export const CANDIDATE_REJECT_REASON_CODES = new Set(
  CANDIDATE_REJECT_OPTIONS.map((option) => option.value),
);

export const WATCHLIST_REMOVE_REASON_CODES = new Set([
  ...CANDIDATE_REJECT_OPTIONS.map((option) => option.value),
  'manual_remove',
  'stale_evidence',
]);

export function buildCandidateAddCustomId(candidateId: number, symbol: string): string {
  return `cand_add_${candidateId}_${symbol}`;
}

export function buildCandidateRejectCustomId(candidateId: number, symbol: string): string {
  return `cand_reject_${candidateId}_${symbol}`;
}

export function buildCandidateObserveCustomId(candidateId: number, symbol: string): string {
  return `cand_observe_${candidateId}_${symbol}`;
}

export function buildCandidateRemoveCustomId(
  candidateId: number | null,
  symbol: string,
  reasonCode: string,
): string {
  if (candidateId == null) {
    return `cand_remove_wl_${symbol}_${reasonCode}`;
  }
  return `cand_remove_${candidateId}_${symbol}_${reasonCode}`;
}

export function buildCandidateKeepCustomId(candidateId: number | null, symbol: string): string {
  if (candidateId == null) {
    return `cand_keep_wl_${symbol}`;
  }
  return `cand_keep_${candidateId}_${symbol}`;
}

export function normalizeThemeTag(themeTag: string | null | undefined): string {
  const trimmed = themeTag?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'unthemed';
}

export function reasonCodeLabel(reasonCode: string): string {
  switch (reasonCode) {
    case 'too_early':
      return '太早了';
    case 'not_relevant':
      return '不夠相關';
    case 'already_priced_in':
      return '已反映';
    case 'low_liquidity':
      return '流動性低';
    case 'theme_duplicate':
      return '主題重複';
    case 'no_confidence':
      return '信心不足';
    case 'manual_remove':
      return '手動移除';
    case 'stale_evidence':
      return '久無新證據';
    default:
      return reasonCode;
  }
}

export function withDisclaimer(message: string): string {
  return `${message}\n\n${DISCORD_REPLY_DISCLAIMER}`;
}
