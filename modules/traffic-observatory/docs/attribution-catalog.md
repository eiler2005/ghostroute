# Offline application catalog comparison

The [pilot classifier](../../traffic-intelligence/lib/pilot-catalog.mjs)
accepts one independently verified hostname. It returns a display family
or `null`. It first applies the production catalog and its eligibility
check. Only unclassified names can reach the additional exact matches.
Each candidate must also pass the production eligibility check. Production
rules, routing lists and DNS settings stay unchanged.

## Reviewed sources

The pilot uses the following reviewed roots from V2Fly domain-list-community
at revision `51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c`. Its
[plain domain entries](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/README.md#L104-L105)
cover subdomains. The experiment restricts them to the apex and the exact
labels listed here.

| Upstream list | Selected roots | Additional exact prefixes |
| --- | --- | --- |
| [YouTube](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/youtube#L174) | `youtubekids.com` | `www` |
| [Disney](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/disney#L114) | `disneyplus.com` | `www` |
| [SoundCloud](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/soundcloud#L3) | `soundcloud.com` | `www` |
| [PlayStation](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/playstation#L4) | `playstation.com` | `www`, `store` |
| [Xbox](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/xbox#L9-L14) | `xbox.com`, `gamepass.com` | `www` on `xbox.com` only |
| [Riot](https://github.com/v2fly/domain-list-community/blob/51adeaf86cb21c3a32963d9f4a42e2e3d29f7f9c/data/riot#L29-L53) | `leagueoflegends.com`, `playvalorant.com` | `www` |

This selection adds no broad vendor suffix, shared CDN, ad service,
regular expression or included list. There is no runtime download. A match
describes the destination family. It cannot prove which process used the
network or whether someone played a game or watched a video.

## Validation

Run `node --test tests/test-pilot-catalog.mjs` to check all 16 additions,
production agreement, background exclusions, ambiguous infrastructure
and lookalike names. Replay identical flow increments with the same names
in both catalogs to isolate any change in application coverage. An absent
hostname cannot earn a match through these rules. Refresh the pinned links
and rerun the tests whenever the selection changes.
