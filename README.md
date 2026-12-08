# Trail Replay

Turn a GPX workout into an interactive 3D flyover and a shareable vertical MP4. Trail Replay runs on your computer and includes an offline demo around Interlaken, Switzerland.

## Run locally

With Docker and Docker Compose installed, run this from the project directory.

```sh
git clone https://github.com/programmingninjas/trail-replay.git
cd trail-replay
docker compose up --build
```

Open [localhost:4173](http://localhost:4173). The first build downloads the browser and system packages. After that, the demo can play and export offline. Set `TRAIL_REPLAY_PORT` before running Compose to change the published port.

1. In a Strava activity on the web, open the **…** menu and select **Export GPX**, or use a GPX track from another device or app.
2. Drop the file into Trail Replay. New areas need an internet connection while the host prepares the basemap and elevation data.
3. Play or scrub to follow the moving pointer in the vertical preview. Use **Fit route** to see the whole course and **Reset view** to return to the follow camera. The preview starts at **1×** and also offers **0.5×** and **0.25×**. Routes with a regional imagery pack open in **Satellite** when the imagery is available. Select **Map** for the terrain and street view.
4. Select **Export MP4**, wait for the host to render the selected map view, then select **Download MP4**. The 30-second video uses a vertical 1080 × 1920 frame at 30 fps for Instagram Stories and Reels. Software rendering can take several minutes. [Strava export instructions](https://support.strava.com/en-us/articles/15401919-how-do-i-export-my-strava-data)

## Develop without Docker

Install Node.js 22+, FFmpeg with the `libx264` encoder, and [go-pmtiles 1.31.2](https://github.com/protomaps/go-pmtiles/releases/tag/v1.31.2). Put `ffmpeg` and `pmtiles` on PATH or set `FFMPEG_BIN` and `PMTILES_BIN` to their respective executable paths.

```sh
npm ci
npx playwright install chromium
npm run build
npm start
```

On Windows, the native app enables GPU map rendering when available. FFmpeg uses NVIDIA NVENC when its encoder probe succeeds and otherwise uses `libx264`. Set `TRAIL_REPLAY_SOFTWARE_EXPORT=1` to use software for both.

On Linux, use `npx playwright install --with-deps chromium` to install Chromium’s system dependencies as well. Run `npm test` for the GPX and replay checks. Set `TRAIL_REPLAY_DATA` to change the map cache directory. Advanced deployments can set `BASEMAP_ARCHIVE_URL` and `TERRAIN_ARCHIVE_URL` to compatible PMTiles mirrors. The basemap uses the Protomaps v4 schema and the terrain uses 512-pixel Terrarium tiles.

## GPX and storage

Hosts can add a regional Satellite layer by placing a raster PMTiles archive at `imagery/region.pmtiles` inside `TRAIL_REPLAY_DATA` and restarting the app. Use 256-pixel tiles, geographic bounds, and plain-text `attribution` in the archive metadata. Trail Replay draws the regional layer over EOxCloudless in the preview and MP4. Transparent edges let EOxCloudless show through. Use imagery with terms that cover your video exports.

Trail Replay accepts GPX tracks and routes up to 10 MB and 150,000 points. The 30-second flyover follows recorded pace when timestamps increase within every segment and uses an even pace otherwise. The replay jumps between recorded segments, shows cumulative distance, and shows speed when the file has usable timestamps. The route details show elevation gain and a profile when elevation data is available. Satellite uses a 46° tilt with high-contrast neighborhood labels. Routes crossing the antimeridian or spanning more than the map download limit need to be split.

The host keeps imported coordinates in memory and temporarily stores exports until the replay has been idle for an hour. Imported data stays on the self-hosted instance. Automatic map preparation downloads byte ranges from open-data archives corresponding to the map area. Satellite view requests imagery tiles from EOX as they come into view and caches them on the host. Cached imagery and map extracts persist across restarts in the Compose volume. The supplied Compose configuration binds to localhost and is intended for personal use. The app has no public accounts or login.

## Credits

The app source uses the MIT license. The bundled map data and third-party dependencies retain their own terms.

- `demo/base.pmtiles` is a regional subset of the Protomaps v4 archive. Protomaps distributes it as a Produced Work under the Open Database License (ODbL). © OpenStreetMap contributors. [OpenStreetMap copyright](https://www.openstreetmap.org/copyright) · [Protomaps archive and terms](https://source.coop/protomaps/openstreetmap)
- `demo/terrain.pmtiles` is an extract from the Mapterhorn planet dataset, including Swiss elevation data © swisstopo. The source elevations retain their individual licenses. [Terrain data sources and attribution](https://mapterhorn.com/attribution/)
- `demo/imagery.pmtiles` is a regional extract of SWISSIMAGE, © swisstopo. Includes material © (2016-2018) Planet. All rights reserved. [SWISSIMAGE source and credit](https://www.swisstopo.admin.ch/en/orthoimage-swissimage-10) · [Swisstopo redistribution terms](https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices)
- The app requests the 2016 EOxCloudless layer from EOX at runtime. The 2016 layer is available under CC BY 4.0, with fair-use terms for the public endpoint. [EOxCloudless terms and attribution](https://cloudless.eox.at/documentation/faq) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- The demo track is a synthetic illustration around Harder Kulm. Its geometry and elevations are approximate and the file is intended for testing replay.
