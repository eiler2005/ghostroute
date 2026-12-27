// The public mobile proxy removes external stylesheets. Keep the critical dashboard CSS in the first response.
export function DashboardStyle() {
  return <style>{`
#dashboard-home{--secondary:#cbd0d5;--danger:#ff737e;--mint:#62e6bc;--lavender:#ad9bff;--warn:#f5bb62;--text:#f2f4f5;--tint:#62e6bc12;--panel:#181c21;--line:#2c333b;background:#101316;--muted:#a9b5c3}
#dashboard-home .dashboard-analytics,#dashboard-home .dashboard-hero,#dashboard-home .inside,#dashboard-home .dashboard-rank-grid{gap:14px}
#dashboard-home .inside{display:grid;grid-template-columns:minmax(0,1fr)}
#dashboard-home .leaders{border:1px solid var(--line);border-radius:14px;background:var(--panel);padding:16px 18px;min-width:0}
#dashboard-home .leaders-head,#dashboard-home .leaders-head a{display:flex;align-items:center;justify-content:space-between;gap:6px}
#dashboard-home .leaders-head a{color:var(--mint);font-size:14px;min-height:32px}
#dashboard-home .leaders h2{margin:0;font-size:18px}
#dashboard-home .leaders-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;margin:12px 0}
#dashboard-home .leaders-grid>div{--accent:var(--mint);min-width:0}
#dashboard-home .leaders-grid>div+div{--accent:var(--lavender);border-left:1px solid var(--line);padding-left:18px}
#dashboard-home .leaders-grid>div:last-child{--accent:var(--warn)}
#dashboard-home .leaders h3{margin:0 0 6px;font-size:14px;color:var(--accent)}
#dashboard-home .leaders ol{list-style:none;padding:0;margin:0}
#dashboard-home .leaders li{display:flex;align-items:center;gap:10px;font-size:14px;min-height:36px;font-variant-numeric:tabular-nums}
#dashboard-home .leaders p,#dashboard-home .leaders small{margin:0;font-size:13px;color:var(--muted);line-height:1.45}
#dashboard-home .leaders small{min-width:48px;text-align:right}
#dashboard-home .leader-name{min-width:0;flex:1}
#dashboard-home .leader-name :is(span,a){display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.8}
#dashboard-home .leader-name a:hover{text-decoration:underline}
#dashboard-home .leader-name i{display:block;height:3px;background:var(--accent);border-radius:4px}
@media(max-width:1150px){
  #dashboard-home .leaders-grid{grid-template-columns:minmax(0,1fr);gap:14px}
  #dashboard-home .leaders-grid>div+div{border:0;border-top:1px solid var(--line);padding:12px 0 0}
  #dashboard-home .leaders-head a{min-height:44px}
  #dashboard-home .leaders{padding:10px 14px}
  #dashboard-home .leaders li{font-size:15px}
}
#dashboard-home .card{padding:18px;border-radius:15px}
#dashboard-home .nav-section{margin-top:14px}
#dashboard-home .nav{min-height:39px}
#dashboard-home .topbar{min-height:68px}
#dashboard-home .overview-tools{margin-bottom:14px}
#dashboard-home .signal,#dashboard-home .readings,#dashboard-home .fold{border-radius:14px;border:1px solid var(--line);background:var(--panel);min-width:0}
#dashboard-home .signal{--tone:var(--warn);background:color-mix(in srgb,var(--tone) 6%,#111619);border-color:color-mix(in srgb,var(--tone) 24%,#14181c)}
#dashboard-home .critical{--tone:var(--danger)}
#dashboard-home .quiet{--tone:var(--mint)}
#dashboard-home :is(.signal,.sources,.fold)>summary{display:flex;align-items:center;gap:10px;padding:12px 18px;font-size:15px;cursor:pointer;min-height:48px;list-style:none}
#dashboard-home :is(.signal,.sources,.fold)>summary::-webkit-details-marker{display:none}
#dashboard-home :is(.signal,.sources,.fold)>summary:after{content:"";flex:none;width:7px;height:7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:-4px 3px 0 5px}
#dashboard-home :is(.signal,.sources,.fold)[open]>summary:after{transform:rotate(225deg);margin-top:4px}
#dashboard-home :is(.signal,.sources,.fold)>summary:hover{background:#ffffff05;border-radius:13px}
#dashboard-home .signal>summary{color:var(--tone)}
#dashboard-home .signal svg{flex:none}
#dashboard-home :is(.signal,.sources,.fold)>summary>span{display:flex;align-items:center;gap:10px;margin-left:auto;color:var(--muted);font-size:13px;flex-wrap:wrap}
#dashboard-home .signal>summary span{color:inherit;text-transform:capitalize}
#dashboard-home .signal>div,#dashboard-home .fold>.inside{padding:0 12px 12px}
#dashboard-home .jump{display:flex;align-items:center;gap:5px;color:var(--mint);padding:10px;font-size:14px}
#dashboard-home .meters{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:18px 0}
#dashboard-home .meters>div{padding:0 18px;min-width:0}
#dashboard-home .meters>div+div{border-left:1px solid var(--line)}
#dashboard-home .meters h2{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:500;letter-spacing:0;color:var(--secondary);margin:0}
#dashboard-home .meters svg{width:16px;height:16px;color:var(--mint)}
#dashboard-home .meters>div:nth-child(even) svg{color:var(--lavender)}
#dashboard-home .meters b{display:block;font-size:clamp(23px,2.1vw,32px);letter-spacing:-.04em;margin:4px 0;font-weight:620}
#dashboard-home .meters small{display:block;color:var(--muted);font-size:13px;white-space:pre-wrap}
#dashboard-home .sources{border-top:1px solid var(--line)}
#dashboard-home .sources>summary{font-size:13px;padding-block:8px;min-height:38px;color:var(--secondary)}
#dashboard-home .sources>summary span{color:var(--mint)}
#dashboard-home .readings>p{margin:0 18px 12px;font-size:13px;color:var(--muted)}
#dashboard-home .fold>summary{min-height:57px;font-size:17px}
#dashboard-home .fold[open]>.inside>.card,#dashboard-home .inside .dashboard-rank-card{background:#13171b}
#dashboard-home .dashboard-channels p,#dashboard-home .dashboard-channels summary{font-size:13px}
#dashboard-home .dashboard-channels summary{color:var(--mint);padding-top:6px}
#dashboard-home .dashboard-traffic-card,#dashboard-home .dashboard-split{min-height:310px}
#dashboard-home .dashboard-card-head{margin-bottom:12px}
#dashboard-home .dashboard-channel-list strong{font-size:21px}
#dashboard-home .split-graphic{min-height:142px}
#dashboard-home .mobile-shell>.signal,#dashboard-home .mobile-shell>.fold,#dashboard-home .mobile-shell>.readings{margin:12px 0}
#dashboard-home .mobile-shell .fold>summary{font-size:16px}
#dashboard-home .mobile-shell .fold>.inside,#dashboard-home .mobile-shell .signal>div{padding:0 6px}
#dashboard-home .mobile-shell .mobile-daily{margin-top:12px}
#dashboard-home .mobile-shell .mobile-status{margin:4px 0}
#dashboard-home .mobile-shell .mobile-card{border-radius:15px}
@media(max-width:980px){
 #dashboard-home .meters{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:16px}
 #dashboard-home .meters>div:nth-child(3){border:0}
 #dashboard-home .system-status{flex-wrap:wrap;gap:10px}
}
@media(max-width:600px){
 #dashboard-home .meters{padding:14px 0;row-gap:14px}
 #dashboard-home .meters>div{padding:0 11px}
 #dashboard-home .meters h2{font-size:13px;gap:5px}
 #dashboard-home .meters small{font-size:12px;line-height:1.4;white-space:normal}
 #dashboard-home .meters b{margin:2px 0}
 #dashboard-home :is(.signal,.sources,.fold)>summary{padding:10px 12px;gap:7px}
 #dashboard-home .signal>summary{font-size:14px}
 #dashboard-home .sources>summary{font-size:12px;min-height:44px}
 #dashboard-home .sources>summary span{font-size:12px}
 #dashboard-home .card{padding:12px}
 #dashboard-home .mobile-shell .mobile-card{padding:14px}
}
#dashboard-home .jump-nav{display:none}
@media(min-width:1120px){
 #dashboard-home .jump-nav{display:flex;grid-area:1/1/2/-1;align-self:start;justify-self:center;gap:18px;position:relative;left:64px;z-index:2;line-height:44px;color:var(--muted);font-size:14px}
 #dashboard-home .jump-nav a:hover{color:var(--mint)}
}
#dashboard-home .sources p{padding:0 18px 10px}
#dashboard-home .mobile-daily .detail-row{padding:9px 0}
#dashboard-home .mobile-shell .meters small{font-size:12px}
#dashboard-home .mobile-shell .meters b.mobile-total{font-size:23px;margin:2px 0}
#dashboard-home .mobile-shell .meters>div{overflow-wrap:anywhere}
#dashboard-home .mobile-shell .meters h2{flex-wrap:wrap}
#dashboard-home .mobile-shell .sources>summary{flex-wrap:wrap}
#dashboard-home .signal>summary{overflow-wrap:anywhere}
#dashboard-home .inside>*{min-width:0}

#dashboard-home .explore{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:19px;min-width:0;scroll-margin-top:14px;container-type:inline-size}
#dashboard-home .explore :is(.xp-title,h2,.xp-tools,form,nav,.xp-caption,.xp-row,.xp-pages){display:flex;align-items:center;gap:10px}
#dashboard-home .explore :is(.xp-title,.xp-tools,.xp-caption){justify-content:space-between;flex-wrap:wrap}
#dashboard-home .explore h2{margin:0;font-size:19px}
#dashboard-home .explore h2 svg,#dashboard-home .xp-direct,#dashboard-home .explore a:not(.xp-row),#dashboard-home .xp-shortcut{color:var(--mint)}
#dashboard-home .explore .xp-title a{display:flex;align-items:center;gap:4px;font-size:14px}
#dashboard-home .xp-tools{margin:17px 0 9px}
#dashboard-home .explore form{flex:1;max-width:460px;min-width:0}
#dashboard-home .explore select,#dashboard-home .explore button,#dashboard-home .explore nav a{background:#242b33;border:1px solid #39414b;padding:8px 13px;border-radius:9px;color:var(--text);font-size:14px;min-height:40px}
#dashboard-home .explore select{min-width:0;flex:1;text-overflow:ellipsis}
#dashboard-home .explore button{color:var(--mint)}
#dashboard-home .explore nav{gap:0;background:#101316;border-radius:9px;padding:3px}
#dashboard-home .explore nav a:not(.xp-row){border:0;background:none;color:var(--muted);min-height:34px;padding:7px 16px}
#dashboard-home .explore nav a[aria-current]:not(.xp-row){background:#2b333c;color:var(--text)}
#dashboard-home .xp-note,#dashboard-home .xp-row small{color:var(--muted);font-size:13px;line-height:1.55}
#dashboard-home .xp-note strong{color:var(--secondary)}
#dashboard-home .xp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin:16px 0}
#dashboard-home .xp-grid>div{background:#12161a;border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere;scroll-margin-top:16px;min-width:0}
#dashboard-home .xp-grid p{padding:10px 14px;font-size:14px}
#dashboard-home .xp-caption{min-height:46px;padding:10px 14px;color:var(--secondary);font-size:14px;font-weight:600}
#dashboard-home .xp-caption a{font-size:13px;font-weight:500}
#dashboard-home .explore .xp-row{padding:13px 14px;border-top:1px solid var(--line);font-size:15px;min-height:68px}
#dashboard-home .xp-row:last-child{border-radius:0 0 11px 11px}
#dashboard-home .xp-row:hover,#dashboard-home .explore button:hover{background:#242c32}
#dashboard-home .xp-row[aria-current]{background:#62e6bc12;box-shadow:inset 3px 0 var(--mint);color:var(--mint)}
#dashboard-home .xp-row small{display:block;margin-top:3px}
#dashboard-home .xp-row strong{font-weight:550}
#dashboard-home .xp-row b{margin-left:auto;white-space:nowrap;font-size:14px;font-weight:500}
#dashboard-home .xp-row svg{flex:none;color:var(--muted)}
#dashboard-home .xp-pages{justify-content:center;padding:12px;font-size:14px}
#dashboard-home .xp-shortcut{display:block;text-align:center;padding:11px;background:var(--tint);border-radius:10px;font-size:14px}
#dashboard-home .mobile-shell .explore{margin-block:14px;padding:13px}
@container(max-width:700px){
 #dashboard-home .xp-grid{grid-template-columns:minmax(0,1fr);gap:10px}
 #dashboard-home .explore form{flex-basis:100%}
 #dashboard-home .explore select{font-size:16px;min-height:44px}
 #dashboard-home .explore button{min-height:44px}
 #dashboard-home .xp-row small{font-size:12px}
 #dashboard-home .explore .xp-row{padding:12px 10px;gap:6px}
 #dashboard-home .explore nav{flex:1}
 #dashboard-home .explore nav a{flex:1;text-align:center}
}
@media(min-width:1120px) and (max-width:1230px){#dashboard-home .jump-nav{gap:10px;font-size:13px;left:62px}}
@media(max-width:1119px){#dashboard-home .jump-nav{display:flex;grid-column:1/-1;grid-row:2;gap:14px;flex-wrap:wrap;font-size:14px}}

#dashboard-home .xp-coverage{padding:16px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
#dashboard-home .xp-coverage strong{color:var(--secondary);font-weight:550}
#dashboard-home .xp-coverage>div{margin:12px 0}
#dashboard-home .xp-coverage>div div{display:flex;justify-content:space-between;gap:4px;flex-wrap:wrap}
#dashboard-home .xp-coverage b{color:var(--text);font-weight:500}
#dashboard-home .xp-coverage progress{display:block;width:100%;height:6px;border:0;border-radius:4px;overflow:hidden;background:#323b44;appearance:none;margin-top:7px;--fill:var(--mint)}
#dashboard-home .xp-coverage>div+div progress{--fill:var(--lavender)}
#dashboard-home .xp-coverage progress::-webkit-progress-bar{background:#323b44}
#dashboard-home .xp-coverage progress::-webkit-progress-value{background:var(--fill)}
#dashboard-home .xp-coverage progress::-moz-progress-bar{background:var(--fill)}
#dashboard-home .explore [role=status]{color:var(--warn);font-size:14px}
#dashboard-home .explore select{appearance:none;min-height:44px;background:#242b33 url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27%3E%3Cpath d=%27M3 6l5 5 5-5%27 fill=%27none%27 stroke=%27%23bbc6d0%27 stroke-width=%271.5%27/%3E%3C/svg%3E") right 10px center no-repeat;padding-right:30px}
#dashboard-home .xp-row small{max-width:100%;overflow-wrap:anywhere}
#dashboard-home .xp-row>div{min-width:0}
`}</style>;
}
