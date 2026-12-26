# Быстрый старт

Это руководство по первоначальной установке. Сначала сверьте
[карту системы](architecture.md#карта-системы), [каналы](channels.md) и
[границы развёртывания](../ansible/README.md). Для обновления одного
модуля используйте [его инструкцию](../modules/README.md).
Шаги 5–8 изменяют инфраструктуру или создают приватные профили.
Существующие профили сохраняйте при обновлении.

## 1. Что должно быть готово

### Роутер

- ASUS RT-AX88U Pro или совместимый Asuswrt-Merlin `3006.x`.
- SSH включен: `Administration -> System -> Enable SSH -> LAN only`.
- JFFS custom scripts включены.
- Entware установлен на USB.
- Для удалённых клиентов выберите [домашний вход](channels.md).
  Старые `wgs1` и `wgc1` в штатном режиме выключены. Они сохранены только
  для [ручного восстановления](adr/0004-deprecated-wireguard-cold-fallback.md).

### VPS

- VPS/Ubuntu host доступен по SSH.
- Docker Compose установлен.
- Общий Caddy на `:443` используется как system listener with layer4 plugin.
- Xray/3x-ui stack живет отдельно в `/opt/stealth`.

### Control machine

- macOS/Linux.
- `ssh`, `scp`, `nc`.
- Ansible.
- `qrencode` для генерации QR.
- SSH-ключи к роутеру и VPS.
- `~/.vault_pass.txt` для Ansible Vault.

---

## 2. SSH к роутеру

В web UI роутера:

```text
Administration -> System -> Service
Enable SSH: LAN only
Allow SSH password login: Yes during setup, optional later
SSH port: 22
```

Проверка:

```bash
ssh -o PubkeyAcceptedAlgorithms=+ssh-rsa admin@<router_lan_ip>
```

`deploy.sh` уже использует параметры, подходящие для Merlin/dropbear.

---

## 3. Локальные secrets

Router deploy secrets:

```bash
mkdir -p secrets
cp .env.example secrets/router.env
```

Минимально полезно указать:

```text
ROUTER=<router_lan_ip>
ROUTER_USER=admin
SSH_IDENTITY_FILE=/Users/<user>/.ssh/id_rsa
```

Stealth secrets:

```bash
./modules/secrets-management/bin/init-stealth-vault.sh
```

или вручную:

```bash
cd ansible
ansible-vault edit secrets/stealth.yml
```

В документации и чатах допускаются только fake-примеры:

```yaml
router_ssh_host: "<router_lan_ip>"
reality_server_public_key: "FAKE_PUBLIC_KEY"
clients:
  - name: "iphone-1"
    uuid: "00000000-0000-4000-8000-000000000001"
    short_id: "FAKE_SHORT_ID"
```

---

## 4. Локальные проверки

Перед обычным push запускай быстрый набор:

```bash
./tests/run-fast.sh
```

Для изменения интерфейса Console проверьте его на локальной тестовой базе.
Условия запуска и приёмки описаны в [руководстве по тестам](../modules/ghostroute-console/docs/testing.md).

```bash
(cd modules/ghostroute-console/app && npm run test:e2e:gui)
```

Полный локальный compatibility-набор:

```bash
./tests/run-all.sh
```

Перед крупным UI merge можно прогнать полный e2e:

```bash
./tests/run-all.sh --full
```

Опциональный pre-commit hook:

```bash
pre-commit install
pre-commit run --all-files
```

Hook запускает repo secret scan и shell syntax check. Он не устанавливается
автоматически.

---

## 5. Deploy VPS

```bash
cd ansible
ansible-playbook playbooks/00-bootstrap-vps.yml
ansible-playbook playbooks/10-stealth-vps.yml
```

Этот шаг управляет:

- Caddy L4 integration.
- Xray/3x-ui Reality inbound.
- `/opt/stealth` Docker Compose.
- UFW rules.
- 3x-ui clients from vault.

---

## 6. Deploy Router Base Layer

```bash
cd ..
ROUTER=<router_lan_ip> ./deploy.sh
```

Этот шаг доставляет и применяет:

- `dnsmasq.conf.add`
- `dnsmasq-stealth.conf.add`
- retired `dnsmasq-vpn-upstream.conf.add` fallback block
- `static-networks.txt`
- `firewall-start`
- `nat-start`
- cron/reporting scripts
- `domain-auto-add.sh`

---

## 7. Deploy Router Stealth Layer

```bash
cd ansible
ansible-playbook playbooks/20-stealth-router.yml
```

Этот шаг управляет:

- `sing-box`
- sing-box REDIRECT inbound on `0.0.0.0:<lan-redirect-port>`
- `dnscrypt-proxy` on `127.0.0.1:<dnscrypt-port>`
- `STEALTH_DOMAINS`
- LAN TCP REDIRECT and UDP/443 fallback rules
- `/jffs/scripts/stealth-route-init.sh`

---

## 8. Generate QR Profiles

```bash
ansible-playbook playbooks/30-generate-client-profiles.yml
```

Результат:

```text
ansible/out/clients-home/iphone-1.png
ansible/out/clients-home/iphone-1.conf
...
ansible/out/clients-home/macbook.png
ansible/out/clients-home/qr-index.html
```

Откройте `ansible/out/clients-home/qr-index.html` локально и сканируйте QR с нужных устройств.

---

## 9. Verify

```bash
ansible-playbook playbooks/99-verify.yml
cd ..
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
```

Штатная схема для домашней сети без индивидуальных исключений

```text
br0 TCP     -> STEALTH_DOMAINS / VPN_STATIC_NETS -> nat REDIRECT :<lan-redirect-port> -> sing-box -> Reality
br0 UDP/443 -> STEALTH_DOMAINS / VPN_STATIC_NETS -> DROP -> TCP fallback
OUTPUT      -> main routing by default, explicit proxy only for diagnostics
wgs1 / wgc1 -> disabled, cold fallback only
```

Проверка настроек роутера

```sh
iptables -t nat -S PREROUTING | grep REDIRECT
iptables -S FORWARD
ipset list STEALTH_DOMAINS | awk '/^Number of entries:/ {print $4}'
```

Сверьте правила с [матрицей маршрутов](architecture.md#routing-matrix).
В штатной конфигурации нет DNS-записей с выходом через старый WireGuard.
Отдельно проверьте домашний вход с реального клиента.

---

## 10. Проверка соединений и наблюдений

С домашнего устройства проверьте обычное направление и одно из управляемого
каталога. Сопоставьте фактический выход с [политикой маршрутов](routing-policy-principles.md).
Повторите проверку с удалённого клиента через его настроенный канал.
Проверьте [DNS](dns-policy.md) и [доступность приложения](privacy-assurance.md).

Если установлена Console, дождитесь [первой сверенной публикации](traffic-publication.md#ru).
Успешное соединение с интернетом и полнота наблюдений проверяются отдельно.

---

## 11. Дополнительные материалы

- [Модули и их задачи](../modules/README.md)
- [Данные трафика и публикация](traffic-publication.md#ru)

- [architecture.md](architecture.md)
- [modules/routing-core/docs/channel-routing-operations.md](../modules/routing-core/docs/channel-routing-operations.md)
- [modules/dns-catalog-intelligence/docs/domain-management.md](../modules/dns-catalog-intelligence/docs/domain-management.md)
- [troubleshooting.md](troubleshooting.md)
