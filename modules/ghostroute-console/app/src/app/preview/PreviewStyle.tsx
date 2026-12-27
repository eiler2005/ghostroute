// The public mobile proxy removes external stylesheets. Keep these rules local to the experiment.
export function PreviewStyle() {
  return <style>{`
#review{--secondary:#cbd0d5;--danger:#ff737e;--mint:#62e6bc;--lavender:#ad9bff;--warn:#f5bb62;--text:#f2f4f5;--tint:#62e6bc12;--panel:#181c21;--line:#2c333b;background:#101316;--muted:#a9b5c3}
#review .dashboard-analytics,#review .dashboard-hero,#review .inside,#review .dashboard-rank-grid{gap:14px}
#review .inside{display:grid;grid-template-columns:minmax(0,1fr)}
#review .card{padding:18px;border-radius:15px}
#review .nav-section{margin-top:14px}
#review .nav{min-height:39px}
#review .topbar{min-height:68px}
#review .compare{font-size:14px;color:var(--muted)}
#review .overview-tools{margin-bottom:14px}
#review .signal,#review .readings,#review .fold{border-radius:14px;border:1px solid var(--line);background:var(--panel);min-width:0}
#review .signal{--tone:var(--warn);background:color-mix(in srgb,var(--tone) 6%,#111619);border-color:color-mix(in srgb,var(--tone) 24%,#14181c)}
#review .critical{--tone:var(--danger)}
#review .quiet{--tone:var(--mint)}
#review :is(.signal,.sources,.fold)>summary{display:flex;align-items:center;gap:10px;padding:12px 18px;font-size:15px;cursor:pointer;min-height:48px;list-style:none}
#review :is(.signal,.sources,.fold)>summary::-webkit-details-marker{display:none}
#review :is(.signal,.sources,.fold)>summary:after{content:"";flex:none;width:7px;height:7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:-4px 3px 0 5px}
#review :is(.signal,.sources,.fold)[open]>summary:after{transform:rotate(225deg);margin-top:4px}
#review :is(.signal,.sources,.fold)>summary:hover{background:#ffffff05;border-radius:13px}
#review .signal>summary{color:var(--tone)}
#review .signal svg{flex:none}
#review :is(.signal,.sources,.fold)>summary>span{display:flex;align-items:center;gap:10px;margin-left:auto;color:var(--muted);font-size:13px;flex-wrap:wrap}
#review .signal>summary span{color:inherit;text-transform:capitalize}
#review .signal>div,#review .fold>.inside{padding:0 12px 12px}
#review .jump{display:flex;align-items:center;gap:5px;color:var(--mint);padding:10px;font-size:14px}
#review .meters{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:18px 0}
#review .meters>div{padding:0 18px;min-width:0}
#review .meters>div+div{border-left:1px solid var(--line)}
#review .meters h2{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:500;letter-spacing:0;color:var(--secondary);margin:0}
#review .meters svg{width:16px;height:16px;color:var(--mint)}
#review .meters>div:nth-child(even) svg{color:var(--lavender)}
#review .meters b{display:block;font-size:clamp(23px,2.1vw,32px);letter-spacing:-.04em;margin:4px 0;font-weight:620}
#review .meters small{display:block;color:var(--muted);font-size:13px;white-space:pre-wrap}
#review .sources{border-top:1px solid var(--line)}
#review .sources>summary{font-size:13px;padding-block:8px;min-height:38px;color:var(--secondary)}
#review .sources>summary span{color:var(--mint)}
#review .readings>p{margin:0 18px 12px;font-size:13px;color:var(--muted)}
#review .fold>summary{min-height:57px;font-size:17px}
#review .fold[open]>.inside>.card,#review .inside .dashboard-rank-card{background:#13171b}
#review .dashboard-channels p,#review .dashboard-channels summary{font-size:13px}
#review .dashboard-channels summary{color:var(--mint);padding-top:6px}
#review .dashboard-traffic-card,#review .dashboard-split{min-height:310px}
#review .dashboard-card-head{margin-bottom:12px}
#review .dashboard-channel-list strong{font-size:21px}
#review .split-graphic{min-height:142px}
#review .mobile-shell>.signal,#review .mobile-shell>.fold,#review .mobile-shell>.readings{margin:12px 0}
#review .mobile-shell .fold>summary{font-size:16px}
#review .mobile-shell .fold>.inside,#review .mobile-shell .signal>div{padding:0 6px}
#review .mobile-shell .mobile-daily{margin-top:12px}
#review .mobile-shell .mobile-status{margin:4px 0}
#review .mobile-shell .mobile-card{border-radius:15px}
@media(max-width:980px){
 #review .meters{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:16px}
 #review .meters>div:nth-child(3){border:0}
 #review .system-status{flex-wrap:wrap;gap:10px}
}
@media(max-width:600px){
 #review .meters{padding:14px 0;row-gap:14px}
 #review .meters>div{padding:0 11px}
 #review .meters h2{font-size:13px;gap:5px}
 #review .meters small{font-size:12px;line-height:1.4;white-space:normal}
 #review .meters b{margin:2px 0}
 #review :is(.signal,.sources,.fold)>summary{padding:10px 12px;gap:7px}
 #review .signal>summary{font-size:14px}
 #review .sources>summary{font-size:12px;min-height:44px}
 #review .sources>summary span{font-size:12px}
 #review .card{padding:12px}
 #review .mobile-shell .mobile-card{padding:14px}
}
#review .jump-nav{display:none}
@media(min-width:1120px){
 #review .jump-nav{display:flex;grid-area:1/1/2/-1;align-self:start;justify-self:center;gap:18px;position:relative;left:64px;z-index:2;line-height:44px;color:var(--muted);font-size:14px}
 #review .jump-nav a:hover{color:var(--mint)}
}
#review .sources p{padding:0 18px 10px}
#review .mobile-daily .detail-row{padding:9px 0}
#review .mobile-shell .meters small{font-size:12px}
#review .mobile-shell .meters b.mobile-total{font-size:23px;margin:2px 0}
#review .mobile-shell .meters>div{overflow-wrap:anywhere}
#review .mobile-shell .meters h2{flex-wrap:wrap}
#review .mobile-shell .sources>summary{flex-wrap:wrap}
#review .signal>summary{overflow-wrap:anywhere}
#review .inside>*{min-width:0}

#review .explore{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:19px;min-width:0;scroll-margin-top:14px;container-type:inline-size}
#review .explore :is(.xp-title,h2,.xp-tools,form,nav,.xp-caption,.xp-row,.xp-pages){display:flex;align-items:center;gap:10px}
#review .explore :is(.xp-title,.xp-tools,.xp-caption){justify-content:space-between;flex-wrap:wrap}
#review .explore h2{margin:0;font-size:19px}
#review .explore h2 svg,#review .xp-direct,#review .explore a:not(.xp-row),#review .xp-shortcut{color:var(--mint)}
#review .explore .xp-title a{display:flex;align-items:center;gap:4px;font-size:14px}
#review .xp-tools{margin:17px 0 9px}
#review .explore form{flex:1;max-width:460px;min-width:0}
#review .explore select,#review .explore button,#review .explore nav a{background:#242b33;border:1px solid #39414b;padding:8px 13px;border-radius:9px;color:var(--text);font-size:14px;min-height:40px}
#review .explore select{min-width:0;flex:1;text-overflow:ellipsis}
#review .explore button{color:var(--mint)}
#review .explore nav{gap:0;background:#101316;border-radius:9px;padding:3px}
#review .explore nav a:not(.xp-row){border:0;background:none;color:var(--muted);min-height:34px;padding:7px 16px}
#review .explore nav a[aria-current]:not(.xp-row){background:#2b333c;color:var(--text)}
#review .xp-note,#review .xp-row small{color:var(--muted);font-size:13px;line-height:1.55}
#review .xp-note strong{color:var(--secondary)}
#review .xp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin:16px 0}
#review .xp-grid>div{background:#12161a;border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere;scroll-margin-top:16px;min-width:0}
#review .xp-grid p{padding:10px 14px;font-size:14px}
#review .xp-caption{min-height:46px;padding:10px 14px;color:var(--secondary);font-size:14px;font-weight:600}
#review .xp-caption a{font-size:13px;font-weight:500}
#review .explore .xp-row{padding:13px 14px;border-top:1px solid var(--line);font-size:15px;min-height:68px}
#review .xp-row:last-child{border-radius:0 0 11px 11px}
#review .xp-row:hover,#review .explore button:hover{background:#242c32}
#review .xp-row[aria-current]{background:#62e6bc12;box-shadow:inset 3px 0 var(--mint);color:var(--mint)}
#review .xp-row small{display:block;margin-top:3px}
#review .xp-row strong{font-weight:550}
#review .xp-row b{margin-left:auto;white-space:nowrap;font-size:14px;font-weight:500}
#review .xp-row svg{flex:none;color:var(--muted)}
#review .xp-pages{justify-content:center;padding:12px;font-size:14px}
#review .xp-shortcut{display:block;text-align:center;padding:11px;background:var(--tint);border-radius:10px;font-size:14px}
#review .mobile-shell .explore{margin-block:14px;padding:13px}
@container(max-width:700px){
 #review .xp-grid{grid-template-columns:minmax(0,1fr);gap:10px}
 #review .explore form{flex-basis:100%}
 #review .explore select{font-size:16px;min-height:44px}
 #review .explore button{min-height:44px}
 #review .xp-row small{font-size:12px}
 #review .explore .xp-row{padding:12px 10px;gap:6px}
 #review .explore nav{flex:1}
 #review .explore nav a{flex:1;text-align:center}
}
@media(min-width:1120px) and (max-width:1230px){#review .jump-nav{gap:10px;font-size:13px;left:62px}}
@media(max-width:1119px){#review .jump-nav{display:flex;grid-column:1/-1;grid-row:2;gap:14px;flex-wrap:wrap;font-size:14px}}

#review .xp-coverage{padding:16px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
#review .xp-coverage strong{color:var(--secondary);font-weight:550}
#review .xp-coverage>div{margin:12px 0}
#review .xp-coverage>div div{display:flex;justify-content:space-between;gap:4px;flex-wrap:wrap}
#review .xp-coverage b{color:var(--text);font-weight:500}
#review .xp-coverage progress{display:block;width:100%;height:6px;border:0;border-radius:4px;overflow:hidden;background:#323b44;appearance:none;margin-top:7px;--fill:var(--mint)}
#review .xp-coverage>div+div progress{--fill:var(--lavender)}
#review .xp-coverage progress::-webkit-progress-bar{background:#323b44}
#review .xp-coverage progress::-webkit-progress-value{background:var(--fill)}
#review .xp-coverage progress::-moz-progress-bar{background:var(--fill)}
#review .explore [role=status]{color:var(--warn);font-size:14px}
#review .explore select{appearance:none;min-height:44px;background:#242b33 url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27%3E%3Cpath d=%27M3 6l5 5 5-5%27 fill=%27none%27 stroke=%27%23bbc6d0%27 stroke-width=%271.5%27/%3E%3C/svg%3E") right 10px center no-repeat;padding-right:30px}
#review .xp-row small{max-width:100%;overflow-wrap:anywhere}
#review .xp-row>div{min-width:0}
`}</style>;
}
