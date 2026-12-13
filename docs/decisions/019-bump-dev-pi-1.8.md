# 019: 開発用の pi を 1.8.0 に上げる

- 日付: 2026-12-08
- 状態: 置き換え済み（→ 021）

## 背景

`package.json` の `@earendil-works/pi-coding-agent`（型チェックと e2e テストが使う版）は 1.5.2 のままだったが、実際に使う pi は 1.8.0 だった。型とテストが、動かしている pi と違う版に対して通っていた。

## 決定

開発用の pi を 1.8.0 に上げる（`package-lock.json` も更新）。`npm run check` は 1.8.0 のまま、コードやテストを変えずに通った（456 件成功、1 件は元からの skip）。

## 理由

- 型チェックと e2e を、実際に使う pi と同じ版で確かめるため
- Dependabot は pi 本体（`@earendil-works/*`）を対象外にしているので、手動で揃える（[setup/development.md](../setup/development.md)）

## 備考

過去の決定記録・計画に書かれた「pi 1.5.2」は、その時点の記録なので書き換えない。
