/**
 * Generates deterministic, offline, CSP-safe (data: URI), gender-neutral
 * Anchor/Sailor-themed SVG avatars for staff profiles.
 */

const NAUTICAL_PALETTES = [
  { bg: '#0f2942', ring: '#38bdf8', accent: '#0ea5e9', stripe: '#f8fafc', text: '#e0f2fe' },
  { bg: '#102a43', ring: '#2dd4bf', accent: '#14b8a6', stripe: '#f1f5f9', text: '#ccfbf1' },
  { bg: '#1e293b', ring: '#f59e0b', accent: '#fbbf24', stripe: '#fef3c7', text: '#fde68a' },
  { bg: '#172554', ring: '#818cf8', accent: '#6366f1', stripe: '#e0e7ff', text: '#e0e7ff' },
  { bg: '#134e4a', ring: '#34d399', accent: '#10b981', stripe: '#d1fae5', text: '#d1fae5' },
  { bg: '#1e1b4b', ring: '#c084fc', accent: '#a855f7', stripe: '#f3e8ff', text: '#f3e8ff' }
];

const ROLE_COLORS = {
  'role-superadmin': { bg: '#1e1b4b', ring: '#f59e0b', accent: '#fbbf24', stripe: '#fef3c7', text: '#fef3c7' },
  'role-admin': { bg: '#0c2d48', ring: '#38bdf8', accent: '#0ea5e9', stripe: '#e0f2fe', text: '#e0f2fe' },
  'role-owner': { bg: '#1c1917', ring: '#f59e0b', accent: '#fbbf24', stripe: '#fde68a', text: '#fef3c7' },
  'role-manager': { bg: '#172554', ring: '#60a5fa', accent: '#3b82f6', stripe: '#dbeafe', text: '#dbeafe' },
  'role-waiter': { bg: '#0f2942', ring: '#2dd4bf', accent: '#14b8a6', stripe: '#ccfbf1', text: '#ccfbf1' },
  'role-cashier': { bg: '#134e4a', ring: '#34d399', accent: '#10b981', stripe: '#d1fae5', text: '#d1fae5' },
  'role-chef': { bg: '#27272a', ring: '#fb923c', accent: '#f97316', stripe: '#ffedd5', text: '#ffedd5' },
  'role-bartender': { bg: '#1e1b4b', ring: '#c084fc', accent: '#a855f7', stripe: '#f3e8ff', text: '#f3e8ff' }
};

function hashSeed(str) {
  let h = 2166136261;
  const s = String(str || 'Sailor');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function getInitials(name) {
  const parts = String(name || 'S').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  const word = parts[0] || 'S';
  return word.slice(0, 2).toUpperCase();
}

export function generateSailorAvatar(seed = 'Sailor', roleId = '') {
  const roleKey = String(roleId || '').toLowerCase();
  const palette = ROLE_COLORS[roleKey] || NAUTICAL_PALETTES[hashSeed(seed) % NAUTICAL_PALETTES.length];
  const initials = getInitials(seed).replace(/[<>&"']/g, '');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="80" height="80">
  <defs>
    <clipPath id="c"><circle cx="40" cy="40" r="38"/></clipPath>
  </defs>
  <circle cx="40" cy="40" r="39" fill="${palette.bg}" stroke="${palette.ring}" stroke-width="2"/>
  <g clip-path="url(#c)">
    <!-- Subtle ocean wave backdrop -->
    <path d="M0 58 Q20 50 40 58 T80 58 L80 80 L0 80 Z" fill="${palette.accent}" opacity="0.22"/>
    <path d="M0 66 Q20 60 40 66 T80 66 L80 80 L0 80 Z" fill="${palette.accent}" opacity="0.32"/>
    <!-- Gender-neutral sailor collar / shoulders -->
    <path d="M16 80 C18 62 28 56 40 56 C52 56 62 62 64 80 Z" fill="${palette.stripe}" opacity="0.16"/>
    <path d="M27 59 L40 70 L53 59" fill="none" stroke="${palette.ring}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    <!-- Classic flat-top sailor cap (gender-neutral) -->
    <ellipse cx="40" cy="23" rx="16" ry="5.5" fill="#f8fafc"/>
    <path d="M25 23 L27 30 Q40 34 53 30 L55 23 Z" fill="#e2e8f0"/>
    <rect x="27" y="27" width="26" height="3.2" rx="1.2" fill="${palette.bg}"/>
    <!-- Small gold anchor badge on cap -->
    <circle cx="40" cy="23" r="2.2" fill="${palette.ring}"/>
    <!-- Initials medallion -->
    <circle cx="40" cy="45" r="13" fill="${palette.bg}" stroke="${palette.ring}" stroke-width="1.5" opacity="0.95"/>
    <text x="40" y="50" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="800" fill="${palette.text}" letter-spacing="0.5">${initials}</text>
  </g>
</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function resolveAvatarUrl(existingUrl, seed = 'Sailor', roleId = '') {
  const url = String(existingUrl || '').trim();
  if (!url || /^https?:\/\/api\.dicebear\.com/i.test(url) || /^https?:\/\/ui-avatars\.com/i.test(url)) {
    return generateSailorAvatar(seed, roleId);
  }
  return url;
}
