// Small in-app illustrations, drawn in the same ink as the stage controls.
// All artwork is decorative and inline, including in the offline desktop bundle.
const star = (x,y,size,color) => `<path transform="translate(${x} ${y}) scale(${size})"
  d="M0 -16 Q2 -2 14 0 Q2 2 0 16 Q-2 2 -14 0 Q-2 -2 0 -16Z" fill="${color}"/>`;
const note = (x,y,deg,scale,color) => `<g transform="translate(${x} ${y}) rotate(${deg}) scale(${scale})" fill="${color}">
  <path d="M-1 1v-31q0-4 4-4l19-3q5-1 5 4v8l-20 3v21c0 13-23 16-22 4 1-6 8-9 14-8z"/>
</g>`;

function speaker(cx) {
  return `<g transform="translate(${cx} 230)">
    <circle r="55" fill="#d64155" stroke-width="4"/>
    <circle r="51" fill="#fff0d4" stroke-width="4"/>
    <circle r="43" fill="#472247" stroke-width="4"/>
    <g fill="none" stroke="#6f4266" stroke-width="1.5">
      <circle r="37"/><circle r="32"/><circle r="27"/>
    </g>
    <path d="M-36-10Q-28-35-6-36M31 19q-3 7-13 12" fill="none" stroke="#a1798a" stroke-width="4"/>
    <circle r="20" fill="#ffac8d" stroke-width="4"/>
    <circle r="14" fill="#ffe6c7" stroke="none"/>
    <circle r="4" fill="#512347" stroke="none"/>
  </g>`;
}

export const radioArt = `<svg class="radio-art" viewBox="0 0 500 344" aria-hidden="true" focusable="false">
  <ellipse cx="250" cy="308" rx="195" ry="16" fill="var(--art-shadow)"/>
  <g fill="none" stroke="var(--art-stroke)" stroke-width="4.5">
    <path d="m50 169-25-14m15 39-22-3m434-26 27-16m-21 42 22-3"/>
    <path d="M82 232c-36 22-41 50-26 48 20-2 3-40-32-8" stroke="#fa8b78"/>
    <path d="M426 251c39 39 61 15 41 8-17-6-13 27 5 33" stroke="#fa8b78"/>
  </g>
  ${note(85,89,-14,1.16,'#ff5e64')}${note(419,74,17,1.12,'var(--art-stroke)')}
  ${star(43,119,.7,'#f6ac54')}${star(154,34,.87,'#ff8c67')}${star(459,111,1.15,'#ff6b6c')}${star(366,54,.65,'#f5a93d')}
  <g transform="rotate(-4 249 195)" stroke="#41193f" stroke-width="5">
    <path d="m351 142 49-103" stroke-width="11"/>
    <path d="m351 142 49-103" stroke="#fff0d7" stroke-width="4"/>
    <circle cx="401" cy="37" r="8.5" fill="#ff7b6e"/>
    <rect x="107" y="285" width="52" height="24" rx="7" fill="#6e3755"/>
    <rect x="341" y="285" width="52" height="24" rx="7" fill="#6e3755"/>
    <rect x="102" y="112" width="42" height="30" rx="8" fill="#ffbf5f"/>
    <rect x="337" y="117" width="28" height="18" rx="4" fill="#fff2dc"/>
    <rect x="366" y="117" width="28" height="18" rx="4" fill="#fff2dc"/>
    <rect x="68" y="127" width="364" height="170" rx="32" fill="#df465e"/>
    <rect x="68" y="127" width="364" height="158" rx="32" fill="#ff776c" stroke-width="4"/>
    <path d="M81 164q0-25 25-25h40m13 0h6" fill="none" stroke="#ffb499" stroke-width="6"/>
    <rect x="103" y="143" width="294" height="23" rx="11" fill="#522849" stroke-width="4"/>
    <path d="M118 154h201" stroke="#ffdfae" stroke-width="3"/>
    <path d="M125 154h185" stroke="#ffdfae" stroke-width="8" stroke-dasharray="1 12" stroke-linecap="butt"/>
    <path d="M202 149v10" stroke="#ff7165" stroke-width="5"/>
    <circle cx="344" cy="154" r="5" fill="#ffd16c" stroke="none"/>
    <circle cx="362" cy="154" r="5" fill="#ffc4b4" stroke="none"/>
    <circle cx="380" cy="154" r="5" fill="#ff6669" stroke="none"/>
    ${speaker(140)}${speaker(360)}
    <rect x="207" y="187" width="86" height="65" rx="11" fill="#ffb887" stroke-width="4"/>
    <rect x="216" y="196" width="68" height="38" rx="9" fill="#fff3d9" stroke-width="3.5"/>
    <rect x="223" y="205" width="54" height="19" rx="9.5" fill="#542749" stroke="none"/>
    <circle cx="234" cy="214.5" r="5.5" fill="#ffc590" stroke="none"/>
    <circle cx="266" cy="214.5" r="5.5" fill="#ffc590" stroke="none"/>
    <path d="M236 243h28" stroke-width="4"/>
    <path d="M224 266h52" stroke-width="7" stroke-dasharray="3 9"/>
    <g transform="translate(249 82) rotate(9)">
      <path d="M-76 3C-82-89 77-89 76 3" fill="none" stroke-width="18"/>
      <path d="M-76 3C-82-89 77-89 76 3" fill="none" stroke="#ff826b" stroke-width="8"/>
      <path d="M-71 23q-14-16 1-34-1-22 21-25 8-19 30-13 17-16 37-1 21-7 31 13 23 2 23 24 14 16 0 33-3 20-24 20-11 18-30 12-16 15-35 0-24 6-33-12-19 1-21-17Z" fill="#ffddb1"/>
      <path d="M-66 21q-13-16 1-31-1-20 20-22 8-19 28-12 17-15 34-1 20-6 29 13 20 1 20 19 15 17-2 31-4 16-23 15-11 15-26 10-17 13-32 0-22 4-29-12-16 0-20-10Z" fill="#fff3db" stroke="none"/>
      <g fill="#ff9b9a" stroke="none"><ellipse cx="-40" cy="12" rx="11" ry="6.5"/><ellipse cx="40" cy="12" rx="11" ry="6.5"/></g>
      <path d="m-36-3 13-3m46 0 13 3" stroke-width="7"/>
      <path d="M-10 5Q0 2 10 5C10 25-10 25-10 5Z" fill="#582245" stroke-width="3"/>
      <path d="M-6 13q6-4 12 0-6 10-12 0Z" fill="#ff7774" stroke="none"/>
      <g fill="#ff7568">
        <rect x="-88" y="-22" width="25" height="53" rx="12"/>
        <rect x="63" y="-22" width="25" height="53" rx="12"/>
      </g>
      <path d="M-78-10v20m156-20v20" stroke="#ffc38d" stroke-width="5"/>
    </g>
  </g>
</svg>`;

export const stageArt = `<svg class="stage-art" viewBox="0 0 360 142" aria-hidden="true" focusable="false">
  <g stroke="var(--wave)" stroke-width="5">
    ${[4,12,21,13,32,47,30,20,37,24,12,4].map((h,i)=>`<path d="M${i*9+11} ${70-h/2}v${h} M${349-i*9} ${70-h/2}v${h}"/>`).join('')}
  </g>
  ${star(121,35,.63,'#ffad54')}${star(238,107,.55,'#ffab54')}${note(116,110,-15,.54,'var(--brand)')}${note(237,44,14,.6,'var(--brand)')}
  <g stroke="#3b2118" stroke-width="4.5" transform="rotate(16 180 73)">
    <rect x="169" y="94" width="22" height="24" rx="7" fill="#fff3d7"/>
    <rect x="151" y="113" width="58" height="12" rx="6" fill="var(--brand)"/>
    <path d="M139 62v4a41 41 0 0 0 82 0v-4" fill="none" stroke-width="10"/>
    <path d="M139 62v4a41 41 0 0 0 82 0v-4" fill="none" stroke="#ffb35e" stroke-width="3"/>
    <rect x="151" y="13" width="58" height="81" rx="29" fill="var(--brand)"/>
    <path d="M160 39q2-14 14-16" fill="none" stroke="#ffc091"/>
    <path d="M153 44h12m30 0h12m-54 10h9m36 0h9"/>
    <path d="M167 65h3m20 0h3m-17 6q4 6 8 0" fill="none" stroke-width="4"/>
    <path d="M162 72h5m26 0h5" stroke="#ffb9a3"/>
  </g>
</svg>`;
