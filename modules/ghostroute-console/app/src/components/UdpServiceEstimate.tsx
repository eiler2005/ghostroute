"use client";

import { useSyncExternalStore } from "react";
import { bytes } from "./Widgets";
import styles from "./TrafficIntelligenceCard.module.css";

const subscribe = () => () => {};
const browserLanguage = () => navigator.language.split("-")[0] === "ru" ? "ru" : "en";
const serverLanguage = () => "en";

export function UdpServiceEstimate({ zoom, teams }: { zoom: number; teams: number }) {
  const language = useSyncExternalStore(subscribe, browserLanguage, serverLanguage);
  const russian = language === "ru";
  return (
    <div className={styles.evidence} lang={language} data-testid="udp-service-estimate">
      <strong>{russian ? "Вероятные UDP-сервисы · средняя уверенность" : "Possible UDP services · medium confidence"}</strong>
      <p className={styles.window}>
        {russian
          ? "Оценка по всей сети за указанный выше период. Не входит в покрытие доменов и приложений."
          : "Network-wide estimate for the window above. Excluded from domain and app coverage."}
      </p>
      <dl>
        <div><dt>Zoom</dt><dd>{bytes(zoom)}</dd></div>
        <div><dt>Teams</dt><dd>{bytes(teams)}</dd></div>
      </dl>
    </div>
  );
}
