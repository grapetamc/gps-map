# GPS Map

KML / KMZ の経路を 2D・3D 地図で表示する、GitHub Pages 版の Route Atlas です。

[地図を開く](https://grapetamc.github.io/gps-map/)

- 「ファイルを追加」またはドラッグ＆ドロップで KML / KMZ を読み込めます。
- 地点・線分の詳細、線色と高度の設定、時刻付き経路の再生、元ファイルと GeoJSON のダウンロードに対応しています。
- ファイルはブラウザー内で解析し、追加した経路は IndexedDB に保存します。閲覧データを消去すると保存した経路も消えます。別の端末やブラウザーへ移す場合は元ファイルをダウンロードしてください。
- Chrome や Edge などの対応ブラウザーでは、「フォルダーを選ぶ」でローカルフォルダーを読み取れます。ページを開いている間は変更を確認し、ページを開き直した後はフォルダーを再選択します。元ファイルの書き換えは行いません。
- オフライン地球の地図データはサイトに同梱しています。初期表示の衛星画像と、標準地図を選んだときは、外部の地図サービスから表示範囲のタイルを取得します。

## 地形と3D建物

「表示設定」で [Cesium ion の読み取り専用トークン](https://cesium.com/learn/ion/cesium-ion-access-tokens/) を入力すると、衛星画像の3Dモードで地形と建物が表示されます。トークンはブラウザー内に保存します。トークンの権限は `assets:read` のみにし、対象アセットを Cesium World Terrain と Cesium OSM Buildings に、許可 URL を `https://grapetamc.github.io` に絞ります。

「高度を立体表示」がオフの線は地形に沿い、オンの線は KML の記録高度で表示されます。

初期表示する公開用の経路は [`default-routes/`](default-routes/) に置きます。GitHub Pages は `main` のルートを Jekyll でビルドし、経路ファイルの一覧を自動生成します。

CesiumJS 1.121 と Pyodide 0.27.7 の配布ファイルおよびライセンスは `vendor/` に同梱しています。
