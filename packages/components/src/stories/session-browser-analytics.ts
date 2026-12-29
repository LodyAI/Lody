// Static example website inside ManagedPreviewSurface. Only the product's
// annotation runtime runs in the frame. There is no analytics service.
const trend =
  'M0 68 C12 68 15 49 26 49 S40 57 52 57 S69 29 81 29 S98 40 110 40 S125 31 137 31 S151 44 162 44 S180 19 192 19 S210 28 220 28 S235 11 250 11';

const labels: Record<string, readonly string[]> = {
  en: ['en', 'Active users', '7 days', 'By device', 'Desktop', 'Mobile'],
  zh_CN: ['zh-CN', '活跃用户', '近 7 天', '设备分布', '桌面端', '移动端'],
  zh_Hant: ['zh-TW', '活躍使用者', '近 7 天', '裝置分布', '電腦', '行動裝置'],
  ja: ['ja', 'アクティブユーザー', '過去7日間', 'デバイス別', 'パソコン', 'スマホ'],
  ko: ['ko', '활성 사용자', '최근 7일', '기기별 비율', '데스크톱', '모바일'],
  es: ['es', 'Usuarios activos', '7 días', 'Por dispositivo', 'Ordenador', 'Móvil'],
  fr: ['fr', 'Utilisateurs actifs', '7 jours', 'Par appareil', 'Ordinateur', 'Mobile'],
  ru: ['ru', 'Аудитория', '7 дней', 'Устройства', 'Компьютер', 'Телефон'],
};

export function analyticsPage(language: string) {
  const [lang, users, period, devices, desktop, mobile] = labels[language] ?? labels.en;
  return `<!doctype html>
<html lang="${lang}">
<meta charset="utf-8">
<style>
  :root { color-scheme: light dark; --page:#f7f9fc; --text:#1a2330; --muted:#5f7086; --rule:#dce3ea; --plot:#087ea4; --positive:#148365 }
  @media (prefers-color-scheme:dark) {
    :root { --page:#10151d; --text:#edf3f9; --muted:#a2afc0; --rule:#263141; --plot:#63d8ef; --positive:#68d8ae }
  }
  body { margin:0; background:var(--page); color:var(--text); font:14px/1.4 system-ui,sans-serif }
  header { display:grid; grid-template-columns: 142px 1fr; align-items:center; gap:16px; margin:16px 20px 0 }
  h1,h2 { font-size:14px; font-weight:550; margin:0 }
  strong { display:block; font-size:32px; letter-spacing:-.04em; font-weight:600; line-height:1.3 }
  small { display:block; color:var(--muted); font-size:12px }
  small b { font-weight:500; color:var(--positive); margin-right:6px }
  figure { margin:0; padding:4px 10px; border-radius:4px; color:var(--plot);
    background:repeating-linear-gradient(transparent 0 21px,var(--rule) 21px 22px) }
  svg { pointer-events:none; display:block; width:100%; height:80px }
  section { margin:16px 20px 0; padding-top:13px; border-top:1px solid var(--rule) }
  ul { list-style:none; padding:0; margin:10px 0 0; max-width:140px }
  li { display:grid; grid-template-columns:1fr auto; gap:6px; font-size:13px; margin-bottom:10px; color:var(--muted) }
  li::after { content:''; grid-column:span 2; height:5px; border-radius:4px; background:linear-gradient(to right,var(--plot) var(--ratio),var(--rule) var(--ratio)) }
  li b { color:var(--text); font-weight:500 }
</style>
<header>
  <div>
    <h1 id="title">${users}</h1>
    <strong>${(12486).toLocaleString(lang)}</strong>
    <small><b>↗ 18%</b><span>${period}</span></small>
  </div>
  <figure id="active-users" aria-labelledby="title">
    <svg viewBox="0 0 258 80" preserveAspectRatio="none">
      <defs>
        <linearGradient id="fill" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".42"/>
          <stop offset="1" stop-color="currentColor" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <path d="${trend} L250 80 H0Z" fill="url(#fill)"/>
      <path d="${trend}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="250" cy="11" r="8" fill="currentColor" opacity=".2"/>
      <circle cx="250" cy="11" r="4" fill="currentColor"/>
    </svg>
  </figure>
</header>
<section>
  <h2>${devices}</h2>
  <ul>
    <li style="--ratio:64%"><span>${desktop}</span><b>64%</b></li>
    <li style="--ratio:36%"><span>${mobile}</span><b>36%</b></li>
  </ul>
</section>
</html>`;
}
