(() => {
    "use strict";

    // Dev: backend on localhost:8000. Production: same origin under /api.
    const IS_LOCAL = ["", "localhost", "127.0.0.1"].includes(location.hostname);

    const CONFIG = {
        center: [31.1700, 27.1875],
        zoom: 16.4,
        pitch: 55,
        bearing: -20,
        timeZone: "Africa/Cairo",
        utcOffsetHours: 2, // fallback only, used if Intl time zones are unavailable
        api: IS_LOCAL ? "http://127.0.0.1:8000/api" : "/api",
        autoRoute: true,
        // Frontend-only stage: show clearly-labelled sample routes when the backend is unreachable.
        // On by default for localhost only; set to false (or deploy on another host) once the backend exists.
        demoRoutes: IS_LOCAL,
        // Try GET {api}/shadows?time=HHMM first; fall back to the in-browser calculation if it isn't there.
        useBackendShadows: true,
        baseTiles: true,
        filterThinShapes: true,
        fetchOverpass: true,
        data: {
            campus: "../data/campus.geojson",
            buildings: "../data/buildings.geojson",
            green: "../data/green.geojson",
            trees: "../data/trees.geojson",
        },
        colors: {
            ground: "#eceff3",
            green: "#cfe2c5",
            building: "#a4b3cd",
            trunk: "#6d5847",
            canopy: "#74a96d",
            shadow: "#46546f",
            shortest: "#1A73E8",
            shaded: "#FF6D00",
        },
        trees: {
            generateIfFewerThan: 30,
            maxGenerated: 1200,
            nearBuilding: 40,
            spacing: 13,
            radius: 3.6,
            baseHeight: 3,
            topHeight: 8.5,
        },
    };

    // Optional overrides without touching this file, e.g. in the HTML before app.js:
    //   <script>window.GSN_CONFIG = { api: "https://my-backend.example/api", demoRoutes: false };</script>
    Object.assign(CONFIG, window.GSN_CONFIG || {});

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const EMPTY = { type: "FeatureCollection", features: [] };
    const fc = (features) => ({ type: "FeatureCollection", features });
    const isPoly = (feature) => /Polygon/.test(feature.geometry?.type);

    const debounce = (fn, ms = 350) => {
        let timeout;
        return (...args) => {
            clearTimeout(timeout);
            timeout = setTimeout(() => fn(...args), ms);
        };
    };

    const formatTime = (minutes) => {
        const hour24 = Math.floor(minutes / 60);
        const hour12 = hour24 % 12 || 12;
        const minute = minutes % 60;
        const period = hour24 >= 12 ? "PM" : "AM";

        return `${String(hour12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${period}`;
    };

    const toSlot = (minutes) =>
        `${String(Math.floor(minutes / 60)).padStart(2, "0")}${String(minutes % 60).padStart(2, "0")}`;

    const state = {
        minutes: 540,
        layers: { buildings: true, trees: true, shadows: true },
        entrances: new Map(),
        mapReady: false,
        area: null,
        bIndex: null,
        buildings: [],
        trees: [],
        origin: CONFIG.center,
    };

    const el = {
        slider: $("#time-slider"),
        tooltip: $("#time-tooltip"),
        sliderWrap: $(".slider"),
        legendTime: $('[data-bind="legend-time"]'),
        start: $("#start"),
        end: $("#end"),
        swap: $("#swap"),
        entrances: $("#entrances"),
        compareToggle: $("#compare-toggle"),
        zoomIn: $("#zoom-in"),
        zoomOut: $("#zoom-out"),
        toggle3D: $("#toggle-3d"),
        compass: $("#compass"),
        needle: $(".compass__needle"),
        sunAz: $('[data-bind="sun-az"]'),
        sunEl: $('[data-bind="sun-el"]'),
        demoNote: $("#demo-note"),
    };

    let map = null;
    let shadowToken = 0;
    let routeToken = 0;

    function updateTime() {
        state.minutes = Number(el.slider.value);
        const label = formatTime(state.minutes);
        const min = Number(el.slider.min);
        const max = Number(el.slider.max);

        el.sliderWrap.style.setProperty("--p", (state.minutes - min) / (max - min));
        el.tooltip.textContent = label;
        el.legendTime.textContent = label;
        el.slider.setAttribute("aria-valuetext", label);
        updateSunReadout();
    }

    const onTimeCommit = debounce(() => {
        updateShadow();
        requestRoute();
    }, 250);

    el.slider.addEventListener("input", () => {
        updateTime();
        onTimeCommit();
    });

    const sidebar = $(".sidebar");
    const grabber = document.createElement("div");
    grabber.className = "sidebar-grabber";
    sidebar.prepend(grabber);

    const SNAP_MIN = 82;
    let startY = 0;
    let startH = 0;
    let dragging = false;

    const setSheetHeight = (height) => {
        const maxHeight = window.innerHeight * 0.92;
        sidebar.style.height = `${Math.max(SNAP_MIN, Math.min(maxHeight, height))}px`;
    };

    const onDragStart = (event) => {
        if (window.innerWidth >= 768) return;

        dragging = true;
        startY = event.clientY;
        startH = sidebar.getBoundingClientRect().height;
        sidebar.classList.add("is-dragging");
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const onDragMove = (event) => {
        if (!dragging) return;
        setSheetHeight(startH + startY - event.clientY);
    };

    const onDragEnd = () => {
        if (!dragging) return;

        dragging = false;
        sidebar.classList.remove("is-dragging");

        const viewportHeight = window.innerHeight;
        const height = sidebar.getBoundingClientRect().height;
        const snaps = [SNAP_MIN, viewportHeight * 0.45, viewportHeight * 0.92];
        const target = snaps.reduce((closest, snap) =>
            Math.abs(snap - height) < Math.abs(closest - height) ? snap : closest
        );

        sidebar.style.height = `${target}px`;
        const body = $(".sidebar__body");
        if (body) body.scrollTop = 0;
    };

    [grabber, $(".brand")].forEach((handle) => {
        handle.addEventListener("pointerdown", onDragStart);
        handle.addEventListener("pointermove", onDragMove);
        handle.addEventListener("pointerup", onDragEnd);
        handle.addEventListener("pointercancel", onDragEnd);
    });

    window.addEventListener("resize", () => {
        if (window.innerWidth >= 768) sidebar.style.height = "";
    });

    function setLayer(name, visible) {
        state.layers[name] = visible;

        $$(`.switch[data-layer="${name}"]`).forEach((switchElement) => {
            switchElement.classList.toggle("is-on", visible);
            switchElement.setAttribute("aria-checked", String(visible));
        });

        $$(`.legend__item[data-layer="${name}"]`).forEach((button) => {
            button.classList.toggle("is-on", visible);
            button.setAttribute("aria-pressed", String(visible));
        });

        applyLayerVisibility();
    }

    $$(".switch, .legend__item").forEach((node) =>
        node.addEventListener("click", () => {
            const name = node.dataset.layer;
            setLayer(name, !state.layers[name]);
        })
    );

    el.swap.addEventListener("click", () => {
        [el.start.value, el.end.value] = [el.end.value, el.start.value];
        requestRoute();
    });

    // "change" already fires on blur/Enter/datalist pick; listening to "blur" too sent the request twice.
    [el.start, el.end].forEach((input) => {
        input.addEventListener("change", requestRoute);
        // select the text on focus so typing replaces "My Location" and the datalist shows matches
        input.addEventListener("focus", () => input.select());
    });

    el.compareToggle.addEventListener("click", () => {
        const isOpen = el.compareToggle.getAttribute("aria-expanded") === "true";
        el.compareToggle.setAttribute("aria-expanded", String(!isOpen));
    });

    el.zoomIn.addEventListener("click", () => map?.zoomIn());
    el.zoomOut.addEventListener("click", () => map?.zoomOut());

    function syncTiltButton() {
        const is3D = (map ? map.getPitch() : CONFIG.pitch) > 10;
        el.toggle3D.textContent = is3D ? "2D" : "3D";
        el.toggle3D.setAttribute("aria-label", is3D ? "Switch to 2D view" : "Switch to 3D view");
    }

    el.toggle3D.addEventListener("click", () => {
        const is3D = (map ? map.getPitch() : CONFIG.pitch) > 10;

        map?.easeTo({
            pitch: is3D ? 0 : CONFIG.pitch,
            bearing: is3D ? 0 : CONFIG.bearing,
            duration: 550,
        });
    });

    el.compass.addEventListener("click", () => map?.easeTo({ bearing: 0, duration: 600 }));

    async function fetchGeoJSON(url) {
        try {
            const response = await fetch(url);
            return response.ok ? await response.json() : null;
        } catch {
            return null;
        }
    }

    function showMapError(message) {
        const box = document.createElement("div");
        box.className = "map-error";
        box.setAttribute("role", "alert");
        box.textContent = message;
        $("#map").appendChild(box);
    }

    function initMap() {
        if (typeof maplibregl === "undefined") {
            showMapError("The map library could not be loaded. Check your internet connection and reload the page.");
            return;
        }

        map = new maplibregl.Map({
            container: "map",
            center: CONFIG.center,
            zoom: CONFIG.zoom,
            pitch: CONFIG.pitch,
            bearing: CONFIG.bearing,
            maxPitch: 70,
            attributionControl: { compact: true },
            style: {
                version: 8,
                glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
                sources: CONFIG.baseTiles
                    ? {
                        esri: {
                            type: "raster",
                            tileSize: 256,
                            maxzoom: 16,
                            tiles: [
                                "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
                            ],
                            attribution: "© Esri, © OpenStreetMap contributors",
                        },
                    }
                    : {},
                layers: [
                    {
                        id: "background",
                        type: "background",
                        paint: { "background-color": CONFIG.colors.ground },
                    },
                    ...(CONFIG.baseTiles
                        ? [
                            {
                                id: "esri-base",
                                type: "raster",
                                source: "esri",
                                paint: { "raster-opacity": 1 },
                            },
                        ]
                        : []),
                ],
            },
        });

        const syncCompass = () => {
            el.needle.style.transform = `rotate(${-map.getBearing()}deg)`;
        };

        syncTiltButton();
        syncCompass();
        map.on("pitch", syncTiltButton);
        map.on("rotate", syncCompass);

        map.on("load", async () => {
            map.setLight?.({
                anchor: "viewport",
                color: "#ffffff",
                intensity: 0.38,
                position: [1.15, 215, 40],
            });

            ["green", "roads", "buildings", "trees", "shadow", "entrances", "routes"].forEach((id) =>
                map.addSource(id, { type: "geojson", data: EMPTY })
            );

            addLayers();
            state.mapReady = true;

            try {
                await loadCampus();
            } catch (error) {
                console.error("Campus data failed to load:", error);
            }

            updateShadow();
            applyLayerVisibility();
        });
    }

    const FOOT = ["footway", "path", "pedestrian", "steps", "cycleway", "track", "corridor", "bridleway"];
    const isFoot = ["in", ["get", "highway"], ["literal", FOOT]];
    const isRoad = ["!", isFoot];

    function addLayers() {
        const lineLayout = { "line-cap": "round", "line-join": "round" };
        const roadLayers = [
            {
                id: "roads-casing",
                filter: isRoad,
                color: "#c8d0dc",
                width: ["interpolate", ["exponential", 1.6], ["zoom"], 14, 2, 17, 10, 20, 38],
            },
            {
                id: "roads",
                filter: isRoad,
                color: "#ffffff",
                width: ["interpolate", ["exponential", 1.6], ["zoom"], 14, 1.2, 17, 7.5, 20, 30],
            },
            {
                id: "paths-casing",
                filter: isFoot,
                color: "#d6dce6",
                width: ["interpolate", ["exponential", 1.6], ["zoom"], 15, 1.2, 17, 5, 20, 16],
            },
            {
                id: "paths",
                filter: isFoot,
                color: "#fbfcfe",
                width: ["interpolate", ["exponential", 1.6], ["zoom"], 15, 0.6, 17, 3.4, 20, 12],
            },
        ];

        map.addLayer({
            id: "green",
            type: "fill",
            source: "green",
            paint: { "fill-color": CONFIG.colors.green, "fill-opacity": 0.95 },
        });

        roadLayers.forEach(({ id, filter, color, width }) =>
            map.addLayer({
                id,
                type: "line",
                source: "roads",
                filter,
                layout: lineLayout,
                paint: { "line-color": color, "line-width": width },
            })
        );

        map.addLayer({
            id: "shadow",
            type: "fill",
            source: "shadow",
            paint: { "fill-color": CONFIG.colors.shadow, "fill-opacity": 0.26 },
        });

        [
            {
                id: "route-casing",
                filter: ["in", ["get", "kind"], ["literal", ["shortest", "shaded"]]],
                color: "#ffffff",
                width: 9,
                opacity: 0.9,
            },
            {
                id: "route-shortest",
                filter: ["==", ["get", "kind"], "shortest"],
                color: CONFIG.colors.shortest,
                width: 5,
                opacity: 1,
                dash: [2, 1.4], // spec 2.4: shortest path is a dashed blue line
            },
            {
                id: "route-shaded",
                filter: ["==", ["get", "kind"], "shaded"],
                color: CONFIG.colors.shaded,
                width: 5,
                opacity: 1,
            },
        ].forEach(({ id, filter, color, width, opacity, dash }) =>
            map.addLayer({
                id,
                type: "line",
                source: "routes",
                filter,
                // dashed lines need butt caps, otherwise round caps close the gaps
                layout: dash ? { ...lineLayout, "line-cap": "butt" } : lineLayout,
                paint: {
                    "line-color": color,
                    "line-width": width,
                    "line-opacity": opacity,
                    ...(dash ? { "line-dasharray": dash } : {}),
                },
            })
        );

        map.addLayer({
            id: "route-points",
            type: "circle",
            source: "routes",
            filter: ["==", ["geometry-type"], "Point"],
            paint: {
                "circle-radius": 6,
                "circle-color": "#fff",
                "circle-stroke-width": 3,
                "circle-stroke-color": "#1c2433",
            },
        });

        map.addLayer({
            id: "buildings",
            type: "fill-extrusion",
            source: "buildings",
            paint: {
                "fill-extrusion-color": CONFIG.colors.building,
                "fill-extrusion-height": ["get", "height"],
                "fill-extrusion-base": 0,
                "fill-extrusion-vertical-gradient": true,
            },
        });

        map.addLayer({
            id: "trees",
            type: "fill-extrusion",
            source: "trees",
            paint: {
                "fill-extrusion-color": ["get", "color"],
                "fill-extrusion-height": ["get", "top"],
                "fill-extrusion-base": ["get", "base"],
                "fill-extrusion-vertical-gradient": true,
            },
        });

        map.addLayer({
            id: "building-labels",
            type: "symbol",
            source: "entrances",
            minzoom: 15.5,
            layout: {
                "text-field": ["get", "name"],
                "text-font": ["Open Sans Semibold"],
                "text-size": 11,
                "text-offset": [0, -0.5],
                "text-anchor": "bottom",
                "text-max-width": 12,
            },
            paint: {
                "text-color": "#1c2433",
                "text-halo-color": "#ffffff",
                "text-halo-width": 1.8,
            },
        });
    }

    const polysOf = (geometry) =>
        geometry.type === "Polygon"
            ? [geometry.coordinates]
            : geometry.type === "MultiPolygon"
                ? geometry.coordinates
                : [];

    function eachCoord(geometry, callback) {
        (function walk(coordinates) {
            if (typeof coordinates[0] === "number") callback(coordinates);
            else coordinates.forEach(walk);
        })(geometry.coordinates);
    }

    function boundsOf(features) {
        let west = 180;
        let south = 90;
        let east = -180;
        let north = -90;
        let hasCoordinates = false;

        features.forEach((feature) =>
            eachCoord(feature.geometry, ([x, y]) => {
                hasCoordinates = true;
                if (x < west) west = x;
                if (x > east) east = x;
                if (y < south) south = y;
                if (y > north) north = y;
            })
        );

        return hasCoordinates ? [[west, south], [east, north]] : null;
    }

    function pointInRing(point, ring) {
        let inside = false;

        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];

            if (
                (yi > point[1]) !== (yj > point[1]) &&
                point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
            ) {
                inside = !inside;
            }
        }

        return inside;
    }

    const M_LAT = 110574;
    const mLng = () => 111320 * Math.cos((state.origin[1] * Math.PI) / 180);
    const toXY = ([lng, lat]) => [
        (lng - state.origin[0]) * mLng(),
        (lat - state.origin[1]) * M_LAT,
    ];
    const toLL = ([x, y]) => [
        x / mLng() + state.origin[0],
        y / M_LAT + state.origin[1],
    ];

    const GREEN_TAGS = {
        landuse: ["grass", "recreation_ground", "village_green", "meadow", "forest"],
        leisure: ["park", "garden", "playground"],
        natural: ["wood", "scrub", "grassland"],
    };

    function classify(features) {
        const result = { buildings: [], roads: [], green: [], treePts: [] };

        features.forEach((feature) => {
            if (!feature.geometry) return;

            const properties = feature.properties || {};
            const type = feature.geometry.type;
            const isPolygon = isPoly(feature);
            const isLineString = /LineString/.test(type);

            if (isPolygon && properties.building) result.buildings.push(feature);
            else if (isLineString && properties.highway) result.roads.push(feature);
            else if (
                isPolygon &&
                Object.entries(GREEN_TAGS).some(([key, values]) => values.includes(properties[key]))
            ) {
                result.green.push(feature);
            } else if (type === "Point" && properties.natural === "tree") {
                result.treePts.push(feature);
            }
        });

        return result;
    }

    const NOT_BUILDINGS = ["roof", "wall", "fence", "no", "ruins", "construction"];

    function filterBuildings(features) {
        return features.filter((feature) => {
            const properties = feature.properties || {};

            if (
                properties.highway ||
                properties.barrier ||
                NOT_BUILDINGS.includes(properties.building)
            ) {
                return false;
            }

            if (CONFIG.filterThinShapes) {
                const polygon = polysOf(feature.geometry)[0];

                if (polygon) {
                    const ring = polygon[0];
                    const scaleX = 111320 * Math.cos((ring[0][1] * Math.PI) / 180);
                    let area = 0;
                    let perimeter = 0;

                    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                        const ax = ring[j][0] * scaleX;
                        const ay = ring[j][1] * M_LAT;
                        const bx = ring[i][0] * scaleX;
                        const by = ring[i][1] * M_LAT;

                        area += ax * by - bx * ay;
                        perimeter += Math.hypot(bx - ax, by - ay);
                    }

                    area = Math.abs(area / 2);
                    if ((2 * area) / perimeter < 4 && perimeter / 2 > 40) return false;
                }
            }

            return true;
        });
    }

    function normalizeHeights(features) {
        features.forEach((feature) => {
            const properties = (feature.properties = feature.properties || {});
            let height = parseFloat(properties.height);

            if (!Number.isFinite(height)) {
                const levels = parseFloat(properties["building:levels"] || properties.levels);
                height = Number.isFinite(levels) ? levels * 3.5 : 10;
            }

            properties.height = height;
        });

        return features;
    }

    function circlePoly(center, radiusM, sides = 10) {
        const [centerX, centerY] = toXY(center);
        const ring = Array.from({ length: sides }, (_, index) => {
            const angle = (index / sides) * Math.PI * 2;
            return toLL([
                centerX + Math.cos(angle) * radiusM,
                centerY + Math.sin(angle) * radiusM,
            ]);
        });

        ring.push(ring[0]);
        return [ring];
    }

    function mulberry32(seed) {
        return () => {
            seed = (seed + 0x6D2B79F5) | 0;
            let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
            return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
        };
    }

    function getBuildingIndex() {
        if (state.bIndex) return state.bIndex;

        state.bIndex = [];

        state.buildings.forEach((feature) =>
            polysOf(feature.geometry).forEach((polygon) => {
                const ring = polygon[0].map(toXY);
                let minx = Infinity;
                let miny = Infinity;
                let maxx = -Infinity;
                let maxy = -Infinity;

                ring.forEach(([x, y]) => {
                    if (x < minx) minx = x;
                    if (x > maxx) maxx = x;
                    if (y < miny) miny = y;
                    if (y > maxy) maxy = y;
                });

                state.bIndex.push({ ring, minx, miny, maxx, maxy });
            })
        );

        return state.bIndex;
    }

    const nearBuilding = ([x, y], distance) =>
        getBuildingIndex().some(
            (building) =>
                x >= building.minx - distance &&
                x <= building.maxx + distance &&
                y >= building.miny - distance &&
                y <= building.maxy + distance
        );

    function segDist(px, py, ax, ay, bx, by) {
        const dx = bx - ax;
        const dy = by - ay;
        const t =
            dx || dy
                ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
                : 0;

        return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    }

    function ringEdgeDist(px, py, ring) {
        let minDistance = Infinity;

        for (let i = 0; i < ring.length - 1; i++) {
            minDistance = Math.min(
                minDistance,
                segDist(px, py, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1])
            );
        }

        return minDistance;
    }

    function generateCampusTrees(greenFeatures, roadFeatures) {
        const treeConfig = CONFIG.trees;
        const random = mulberry32(2026);
        const buildings = getBuildingIndex();

        if (!buildings.length) return [];

        const CELL = 30;
        const hash = new Map();
        const put = (x, y, segment) => {
            const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
            if (!hash.has(key)) hash.set(key, []);
            hash.get(key).push(segment);
        };

        roadFeatures.forEach((feature) => {
            const clear = FOOT.includes(feature.properties?.highway) ? 2.2 : 4.5;
            const lines =
                feature.geometry.type === "LineString"
                    ? [feature.geometry.coordinates]
                    : feature.geometry.coordinates;

            lines.forEach((line) => {
                const points = line.map(toXY);

                for (let i = 0; i < points.length - 1; i++) {
                    const [ax, ay] = points[i];
                    const [bx, by] = points[i + 1];
                    const segment = [ax, ay, bx, by, clear];
                    const count = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 10));

                    for (let index = 0; index <= count; index++) {
                        put(
                            ax + ((bx - ax) * index) / count,
                            ay + ((by - ay) * index) / count,
                            segment
                        );
                    }
                }
            });
        });

        const nearRoad = (x, y) => {
            const cellX = Math.floor(x / CELL);
            const cellY = Math.floor(y / CELL);

            for (let i = cellX - 1; i <= cellX + 1; i++) {
                for (let j = cellY - 1; j <= cellY + 1; j++) {
                    const segments = hash.get(`${i},${j}`);
                    if (segments?.some((segment) =>
                        segDist(x, y, segment[0], segment[1], segment[2], segment[3]) < segment[4]
                    )) {
                        return true;
                    }
                }
            }

            return false;
        };

        const greenRings = greenFeatures
            .filter((feature) => feature.properties?.leisure !== "pitch")
            .flatMap((feature) =>
                polysOf(feature.geometry).map((polygon) => polygon[0].map(toXY))
            );
        const inGreen = (x, y) => greenRings.some((ring) => pointInRing([x, y], ring));

        const distance = treeConfig.nearBuilding;
        const minx = Math.min(...buildings.map((building) => building.minx)) - distance;
        const maxx = Math.max(...buildings.map((building) => building.maxx)) + distance;
        const miny = Math.min(...buildings.map((building) => building.miny)) - distance;
        const maxy = Math.max(...buildings.map((building) => building.maxy)) + distance;

        const trees = [];

        for (
            let gridX = minx;
            gridX <= maxx && trees.length < treeConfig.maxGenerated;
            gridX += treeConfig.spacing
        ) {
            for (
                let gridY = miny;
                gridY <= maxy && trees.length < treeConfig.maxGenerated;
                gridY += treeConfig.spacing
            ) {
                const x = gridX + (random() - 0.5) * treeConfig.spacing * 0.8;
                const y = gridY + (random() - 0.5) * treeConfig.spacing * 0.8;

                let close = false;
                let blocked = false;

                for (const building of buildings) {
                    if (
                        x < building.minx - distance ||
                        x > building.maxx + distance ||
                        y < building.miny - distance ||
                        y > building.maxy + distance
                    ) {
                        continue;
                    }

                    close = true;

                    if (
                        x >= building.minx - 3 &&
                        x <= building.maxx + 3 &&
                        y >= building.miny - 3 &&
                        y <= building.maxy + 3 &&
                        (pointInRing([x, y], building.ring) ||
                            ringEdgeDist(x, y, building.ring) < 3)
                    ) {
                        blocked = true;
                        break;
                    }
                }

                if (!close || blocked || nearRoad(x, y)) continue;
                if (random() > (inGreen(x, y) ? 0.9 : 0.4)) continue;

                trees.push({
                    c: toLL([x, y]),
                    r: treeConfig.radius * (0.8 + random() * 0.5),
                    h: treeConfig.topHeight * (0.85 + random() * 0.35),
                });
            }
        }

        return trees;
    }

    function treesToGeoJSON(trees) {
        const layers = [
            { r: 0.72, b: 0.00, t: 0.24, c: "#547d50" },
            { r: 0.94, b: 0.16, t: 0.46, c: "#638f5e" },
            { r: 1.00, b: 0.38, t: 0.68, c: "#74a36d" },
            { r: 0.84, b: 0.60, t: 0.86, c: "#86b47d" },
            { r: 0.54, b: 0.80, t: 1.00, c: "#99c48f" },
        ];

        return fc(
            trees.flatMap((tree) => {
                const base = CONFIG.trees.baseHeight;
                const span = tree.h - base;
                const features = [
                    {
                        type: "Feature",
                        properties: {
                            base: 0,
                            top: base + span * 0.25,
                            color: CONFIG.colors.trunk,
                        },
                        geometry: {
                            type: "Polygon",
                            coordinates: circlePoly(tree.c, tree.r * 0.16, 8),
                        },
                    },
                ];

                layers.forEach((layer, index) => {
                    const offset = [(index - 2) * 0.0000012, (2 - index) * 0.000001];
                    const center = [tree.c[0] + offset[0], tree.c[1] + offset[1]];

                    features.push({
                        type: "Feature",
                        properties: {
                            base: base + span * layer.b,
                            top: base + span * layer.t,
                            color: layer.c,
                        },
                        geometry: {
                            type: "Polygon",
                            coordinates: circlePoly(center, tree.r * layer.r, 14),
                        },
                    });
                });

                return features;
            })
        );
    }

    const OVERPASS = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    ];

    // Overpass "out geom" elements -> GeoJSON features (nodes -> Point, closed non-highway ways -> Polygon,
    // everything else -> LineString). Returns an array of features, which is what classify() expects.
    function osmToGeoJSON(elements) {
        return elements.flatMap((element) => {
            const tags = element.tags || {};

            if (element.type === "node") {
                if (!Number.isFinite(element.lon) || !Number.isFinite(element.lat)) return [];

                return [{
                    type: "Feature",
                    properties: tags,
                    geometry: { type: "Point", coordinates: [element.lon, element.lat] },
                }];
            }

            if (element.type !== "way" || !Array.isArray(element.geometry) || element.geometry.length < 2) {
                return [];
            }

            const coordinates = element.geometry.map((point) => [point.lon, point.lat]);
            const first = coordinates[0];
            const last = coordinates[coordinates.length - 1];
            const closed = coordinates.length > 3 && first[0] === last[0] && first[1] === last[1];
            const asArea = closed && !tags.highway;

            return [{
                type: "Feature",
                properties: tags,
                geometry: asArea
                    ? { type: "Polygon", coordinates: [coordinates] }
                    : { type: "LineString", coordinates },
            }];
        });
    }

    async function fetchOverpassExtras([[west, south], [east, north]]) {
        const margin = 0.002;
        const bbox = `${(south - margin).toFixed(5)},${(west - margin).toFixed(5)},${(north + margin).toFixed(5)},${(east + margin).toFixed(5)}`;
        const key = `gsn-osm-${bbox}`;

        try {
            const cached = localStorage.getItem(key);
            if (cached) return JSON.parse(cached);
        } catch { }

        const query = `[out:json][timeout:60];(
            way["highway"](${bbox});
            way["landuse"~"grass|recreation_ground|village_green|meadow|forest"](${bbox});
            way["leisure"~"park|garden|pitch|playground"](${bbox});
            way["natural"~"wood|scrub|grassland"](${bbox});
            node["natural"="tree"](${bbox});
        );out geom;`;

        for (const url of OVERPASS) {
            try {
                const response = await fetch(url, {
                    method: "POST",
                    body: `data=${encodeURIComponent(query)}`,
                });

                if (!response.ok) continue;

                const features = osmToGeoJSON((await response.json()).elements || []);

                try {
                    localStorage.setItem(key, JSON.stringify(features));
                } catch { }

                return features;
            } catch (error) {
                console.warn("Overpass request failed:", url, error);
            }
        }

        return null;
    }

    function inArea(features) {
        const area = state.area;
        if (!area) return features;

        return features.filter((feature) => {
            const bounds = boundsOf([feature]);

            return (
                bounds &&
                bounds[1][0] >= area[0][0] &&
                bounds[0][0] <= area[1][0] &&
                bounds[1][1] >= area[0][1] &&
                bounds[0][1] <= area[1][1]
            );
        });
    }

    function applyExtras(all) {
        const parts = {
            roads: inArea(all.roads),
            green: inArea(all.green),
            treePts: inArea(all.treePts),
        };

        map.getSource("roads").setData(fc(parts.roads));
        map.getSource("green").setData(fc(parts.green));

        if (parts.roads.length && map.getLayer("esri-base")) {
            map.setLayoutProperty("esri-base", "visibility", "none");
        }

        const real = parts.treePts
            .map((feature) => ({
                c: feature.geometry.coordinates,
                r: CONFIG.trees.radius,
                h: CONFIG.trees.topHeight,
            }))
            .filter((tree) =>
                nearBuilding(toXY(tree.c), CONFIG.trees.nearBuilding)
            );

        const generated =
            real.length < CONFIG.trees.generateIfFewerThan
                ? generateCampusTrees(parts.green, parts.roads)
                : [];

        state.trees = [...real, ...generated];
        map.getSource("trees").setData(treesToGeoJSON(state.trees));
    }

    async function loadCampus() {
        const all = await fetchGeoJSON(CONFIG.data.campus);
        let parts;

        if (all) {
            parts = classify(all.features);
        } else {
            const buildings = await fetchGeoJSON(CONFIG.data.buildings);
            parts = {
                buildings: buildings ? buildings.features.filter(isPoly) : [],
                roads: [],
                green: [],
                treePts: [],
            };
        }

        const [green, trees] = await Promise.all([
            fetchGeoJSON(CONFIG.data.green),
            fetchGeoJSON(CONFIG.data.trees),
        ]);

        if (green) parts.green.push(...green.features.filter(isPoly));
        if (trees) {
            parts.treePts.push(
                ...trees.features.filter((feature) => feature.geometry?.type === "Point")
            );
        }

        state.buildings = normalizeHeights(filterBuildings(parts.buildings));

        const bounds = boundsOf(state.buildings);

        if (bounds) {
            const marginX = 0.0035;
            const marginY = 0.003;

            state.area = [
                [bounds[0][0] - marginX, bounds[0][1] - marginY],
                [bounds[1][0] + marginX, bounds[1][1] + marginY],
            ];

            map.setMaxBounds([
                [bounds[0][0] - 0.01, bounds[0][1] - 0.008],
                [bounds[1][0] + 0.01, bounds[1][1] + 0.008],
            ]);
            map.setMinZoom(14.5);
            state.origin = [
                (bounds[0][0] + bounds[1][0]) / 2,
                (bounds[0][1] + bounds[1][1]) / 2,
            ];

            state.bIndex = null;
            updateSunReadout();

            const isMobile = window.innerWidth < 768;
            map.fitBounds(bounds, {
                padding: isMobile
                    ? { left: 20, top: 80, right: 20, bottom: 260 }
                    : { left: 360, top: 90, right: 80, bottom: 70 },
                pitch: CONFIG.pitch,
                bearing: CONFIG.bearing,
                duration: 0,
                maxZoom: 18,
            });
        }

        map.getSource("buildings").setData(fc(state.buildings));

        const entrances = buildEntrances(state.buildings);
        map.getSource("entrances").setData(entrances);
        fillEntrances(entrances);

        applyExtras(parts);
        updateShadow();

        // entrances are known now, so the default route can be resolved and drawn
        clearRoute();
        if (CONFIG.autoRoute) requestRoute();

        if (!parts.roads.length && !parts.green.length && CONFIG.fetchOverpass && bounds) {
            const features = await fetchOverpassExtras(state.area);

            if (features) {
                const extra = classify(features);
                parts.roads.push(...extra.roads);
                parts.green.push(...extra.green);
                parts.treePts.push(...extra.treePts);
                applyExtras(parts);
                updateShadow();
            }
        }
    }

    function buildEntrances(buildings) {
        return fc(
            buildings.flatMap((feature) => {
                const name = feature.properties.name || feature.properties["name:en"];
                if (!name) return [];

                const ring = polysOf(feature.geometry)[0][0];
                const length = ring.length;
                const center = ring.reduce(
                    (sum, point) => [sum[0] + point[0] / length, sum[1] + point[1] / length],
                    [0, 0]
                );

                return [
                    {
                        type: "Feature",
                        properties: { name },
                        geometry: { type: "Point", coordinates: center },
                    },
                ];
            })
        );
    }

    function fillEntrances(geojson) {
        el.entrances.innerHTML = "";
        state.entrances.clear();

        geojson.features.forEach((feature) => {
            const name = feature.properties?.name;
            if (!name) return;

            state.entrances.set(name, feature.geometry.coordinates);

            const option = document.createElement("option");
            option.value = name;
            el.entrances.appendChild(option);
        });
    }

    function applyLayerVisibility() {
        if (!state.mapReady) return;

        const visibility = (visible) => (visible ? "visible" : "none");
        map.setLayoutProperty("buildings", "visibility", visibility(state.layers.buildings));
        map.setLayoutProperty("building-labels", "visibility", visibility(state.layers.buildings));
        map.setLayoutProperty("trees", "visibility", visibility(state.layers.trees));
        map.setLayoutProperty("shadow", "visibility", visibility(state.layers.shadows));
    }

    function sunPosition(utcMs, lat, lng) {
        const rad = Math.PI / 180;
        const days = utcMs / 86400000 - 0.5 + 2440588 - 2451545;
        const longitude = rad * -lng;
        const latitude = rad * lat;
        const obliquity = rad * 23.4397;
        const meanAnomaly = rad * (357.5291 + 0.98560028 * days);
        const equationOfCenter =
            rad *
            (1.9148 * Math.sin(meanAnomaly) +
                0.02 * Math.sin(2 * meanAnomaly) +
                0.0003 * Math.sin(3 * meanAnomaly));
        const eclipticLongitude = meanAnomaly + equationOfCenter + rad * 102.9372 + Math.PI;
        const declination = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLongitude));
        const rightAscension = Math.atan2(
            Math.sin(eclipticLongitude) * Math.cos(obliquity),
            Math.cos(eclipticLongitude)
        );
        const hourAngle = rad * (280.16 + 360.9856235 * days) - longitude - rightAscension;

        return {
            altitude: Math.asin(
                Math.sin(latitude) * Math.sin(declination) +
                Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle)
            ),
            azimuth:
                Math.atan2(
                    Math.sin(hourAngle),
                    Math.cos(hourAngle) * Math.sin(latitude) -
                    Math.tan(declination) * Math.cos(latitude)
                ) + Math.PI,
        };
    }

    // UTC offset (in hours) of a time zone at a given instant, e.g. Cairo: 2 in winter, 3 during Egypt's DST.
    function tzOffsetHours(date, timeZone) {
        const label =
            new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
                .formatToParts(date)
                .find((part) => part.type === "timeZoneName")?.value || "GMT";
        const match = /^GMT(?:([+\-\u2212])(\d{1,2})(?::(\d{2}))?)?$/.exec(label);

        if (!match || !match[1]) return 0;

        const hours = Number(match[2]) + Number(match[3] || 0) / 60;
        return match[1] === "+" ? hours : -hours;
    }

    function currentSun(now = new Date()) {
        let year = now.getFullYear();
        let month = now.getMonth();
        let day = now.getDate();
        let offset = CONFIG.utcOffsetHours;

        try {
            const parts = Object.fromEntries(
                new Intl.DateTimeFormat("en-US", {
                    timeZone: CONFIG.timeZone,
                    year: "numeric",
                    month: "numeric",
                    day: "numeric",
                })
                    .formatToParts(now)
                    .map((part) => [part.type, part.value])
            );

            year = Number(parts.year);
            month = Number(parts.month) - 1;
            day = Number(parts.day);
            // offset at midday of the Cairo date: the slider range (08:00-16:00) is always after DST switches
            offset = tzOffsetHours(new Date(Date.UTC(year, month, day, 12)), CONFIG.timeZone);
        } catch {
            // keep the device date and the fixed fallback offset
        }

        const utc = Date.UTC(year, month, day, 0, state.minutes) - offset * 3600000;

        return sunPosition(utc, state.origin[1], state.origin[0]);
    }

    function convexHull(points) {
        const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const cross = (origin, a, b) =>
            (a[0] - origin[0]) * (b[1] - origin[1]) -
            (a[1] - origin[1]) * (b[0] - origin[0]);
        const lower = [];
        const upper = [];

        for (const point of sorted) {
            while (
                lower.length >= 2 &&
                cross(lower.at(-2), lower.at(-1), point) <= 0
            ) {
                lower.pop();
            }
            lower.push(point);
        }

        for (const point of [...sorted].reverse()) {
            while (
                upper.length >= 2 &&
                cross(upper.at(-2), upper.at(-1), point) <= 0
            ) {
                upper.pop();
            }
            upper.push(point);
        }

        return [...lower.slice(0, -1), ...upper.slice(0, -1)];
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = src;
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
        });
    }

    async function ensureClipping() {
        if (typeof polygonClipping !== "undefined") return true;

        const urls = [
            "https://unpkg.com/polygon-clipping@0.15.7/dist/polygon-clipping.umd.min.js",
            "https://cdn.jsdelivr.net/npm/polygon-clipping@0.15.7/dist/polygon-clipping.umd.min.js",
        ];

        for (const url of urls) {
            try {
                await loadScript(url);
                if (typeof polygonClipping !== "undefined") return true;
            } catch {
                console.warn("Could not load polygon-clipping from", url);
            }
        }

        return false;
    }

    // Union in chunks: keeps each call small (no huge argument spread), lets the browser breathe between
    // chunks, and stops early when a newer slider value has already replaced this computation.
    async function unionInChunks(polygons, token, size = 300) {
        const parts = [];

        for (let i = 0; i < polygons.length; i += size) {
            if (token !== shadowToken) return null;

            parts.push(polygonClipping.union(...polygons.slice(i, i + size)));
            await new Promise((resolve) => setTimeout(resolve));
        }

        if (token !== shadowToken) return null;

        return parts.length > 1 ? polygonClipping.union(...parts) : parts[0] || [];
    }

    function updateShadow() {
        if (!state.mapReady) return;

        const token = ++shadowToken;

        setTimeout(async () => {
            if (token !== shadowToken) return;

            // 1) precomputed shadows from the backend, if the endpoint exists
            const remote = await fetchBackendShadow(toSlot(state.minutes));
            if (token !== shadowToken) return;

            if (remote) {
                map.getSource("shadow").setData(remote.collection);
                if (remote.sun) renderSun(remote.sun.azimuth_deg, remote.sun.elevation_deg);
                return;
            }

            // 2) fallback: calculate in the browser
            const sun = currentSun();

            if (sun.altitude < 0.05) {
                map.getSource("shadow").setData(EMPTY);
                return;
            }

            const direction = sun.azimuth + Math.PI;
            const tangentAltitude = Math.tan(sun.altitude);
            const shift = (height) => {
                const length = Math.min(height / tangentAltitude, 140);
                return [Math.sin(direction) * length, Math.cos(direction) * length];
            };

            const polygons = [];

            state.buildings.forEach((feature) => {
                const [dx, dy] = shift(feature.properties.height);

                polysOf(feature.geometry).forEach((polygon) => {
                    const ring = polygon[0].map(toXY);
                    polygons.push([ring], [ring.map(([x, y]) => [x + dx, y + dy])]);

                    for (let i = 0; i < ring.length - 1; i++) {
                        const [ax, ay] = ring[i];
                        const [bx, by] = ring[i + 1];

                        polygons.push([
                            [
                                [ax, ay],
                                [bx, by],
                                [bx + dx, by + dy],
                                [ax + dx, ay + dy],
                                [ax, ay],
                            ],
                        ]);
                    }
                });
            });

            state.trees.forEach((tree) => {
                const [centerX, centerY] = toXY(tree.c);
                const [dxTop, dyTop] = shift(tree.h);
                const [dxBase, dyBase] = shift(CONFIG.trees.baseHeight);
                const [dxMid, dyMid] = shift((tree.h + CONFIG.trees.baseHeight) / 2);
                const trunkRadius = tree.r * 0.16;
                const trunkPoints = [
                    [centerX - trunkRadius, centerY],
                    [centerX + trunkRadius, centerY],
                    [centerX, centerY - trunkRadius],
                    [centerX, centerY + trunkRadius],
                    [centerX + dxBase - trunkRadius, centerY + dyBase],
                    [centerX + dxBase + trunkRadius, centerY + dyBase],
                    [centerX + dxBase, centerY + dyBase - trunkRadius],
                    [centerX + dxBase, centerY + dyBase + trunkRadius],
                ];
                const trunkHull = convexHull(trunkPoints);
                polygons.push([[...trunkHull, trunkHull[0]]]);

                const canopyPoints = [];

                for (let i = 0; i < 12; i++) {
                    const angle = (i / 12) * Math.PI * 2;
                    const cos = Math.cos(angle);
                    const sin = Math.sin(angle);

                    canopyPoints.push(
                        [
                            centerX + dxMid + cos * tree.r,
                            centerY + dyMid + sin * tree.r,
                        ],
                        [
                            centerX + dxTop + cos * (tree.r * 0.72),
                            centerY + dyTop + sin * (tree.r * 0.72),
                        ]
                    );
                }

                const canopyHull = convexHull(canopyPoints);
                polygons.push([[...canopyHull, canopyHull[0]]]);
            });

            const hasClipping = await ensureClipping();
            if (token !== shadowToken) return;

            let merged = polygons;

            if (hasClipping && polygons.length) {
                try {
                    const result = await unionInChunks(polygons, token);
                    if (result === null) return; // a newer computation replaced this one
                    merged = result;
                } catch (error) {
                    console.warn("Shadow union failed, drawing unmerged shapes:", error);
                }
            }

            if (token !== shadowToken) return;

            const coordinates = merged.map((polygon) =>
                polygon.map((ring) => ring.map(toLL))
            );

            map.getSource("shadow").setData(
                fc(
                    coordinates.length
                        ? [
                            {
                                type: "Feature",
                                properties: {},
                                geometry: {
                                    type: "MultiPolygon",
                                    coordinates,
                                },
                            },
                        ]
                        : []
                )
            );
        }, 30);
    }

    const COMPASS_POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

    function renderSun(azimuthDeg, elevationDeg) {
        if (!el.sunAz || !el.sunEl) return;

        if (!Number.isFinite(azimuthDeg) || !Number.isFinite(elevationDeg)) {
            el.sunAz.textContent = "—";
            el.sunEl.textContent = "—";
            return;
        }

        const azimuth = ((azimuthDeg % 360) + 360) % 360;
        el.sunAz.textContent = `${Math.round(azimuth)}° ${COMPASS_POINTS[Math.round(azimuth / 45) % 8]}`;
        el.sunEl.textContent = `${Math.round(elevationDeg)}°`;
    }

    // Solar azimuth (from north, clockwise) and elevation for the chosen departure time.
    // Calculated in the browser; when the backend sends its own "sun" values they replace these.
    function updateSunReadout() {
        const sun = currentSun();
        renderSun((sun.azimuth * 180) / Math.PI, (sun.altitude * 180) / Math.PI);
    }

    const shadowCache = new Map();
    let shadowApiRetryAt = 0;

    // GET {api}/shadows?time=0900 -> GeoJSON FeatureCollection of shadow polygons in lng/lat, optionally with a
    // top-level  "sun": { "azimuth_deg": 135, "elevation_deg": 32 }.  Cached per time slot.
    async function fetchBackendShadow(slot) {
        if (!CONFIG.useBackendShadows) return null;
        if (shadowCache.has(slot)) return shadowCache.get(slot);
        if (Date.now() < shadowApiRetryAt) return null;

        try {
            const response = await fetch(`${CONFIG.api}/shadows?time=${slot}`);
            const data = response.ok ? await response.json() : null;

            if (data?.type === "FeatureCollection" && Array.isArray(data.features)) {
                const result = { collection: data, sun: data.sun || null };
                shadowCache.set(slot, result);
                return result;
            }
        } catch {
            // backend not reachable (yet)
        }

        shadowApiRetryAt = Date.now() + 30000; // don't hammer a missing endpoint on every slider move
        return null;
    }

    // "My Location" is cached for a minute so moving the time slider doesn't re-ask the GPS every time.
    let lastLocation = null;

    function getMyLocation() {
        if (lastLocation && Date.now() - lastLocation.at < 60000) {
            return Promise.resolve(lastLocation.point);
        }

        return new Promise((resolve) =>
            navigator.geolocation.getCurrentPosition(
                (position) => {
                    const point = [position.coords.longitude, position.coords.latitude];
                    lastLocation = { point, at: Date.now() };
                    resolve(point);
                },
                () => resolve(null),
                { timeout: 5000 }
            )
        );
    }

    function resolvePoint(text) {
        const value = text.trim();

        if (state.entrances.has(value)) {
            return Promise.resolve(state.entrances.get(value));
        }

        if (value.toLowerCase() === "my location" && "geolocation" in navigator) {
            return getMyLocation();
        }

        return Promise.resolve(null);
    }

    const STAT_KEYS = [
        "short-dist", "short-time", "short-shade",
        "shade-dist", "shade-time", "shade-shade",
        "net-gain",
    ];

    // Empty the route lines and show "—" instead of stale or placeholder numbers.
    function clearRoute() {
        if (map && state.mapReady) map.getSource("routes").setData(EMPTY);
        if (el.demoNote) el.demoNote.hidden = true;

        STAT_KEYS.forEach((key) => {
            const node = $(`[data-bind="${key}"]`);
            if (node) node.textContent = "—";
        });
    }

    const isOnCampus = ([lng, lat]) =>
        !!state.area &&
        lng >= state.area[0][0] && lng <= state.area[1][0] &&
        lat >= state.area[0][1] && lat <= state.area[1][1];

    // Demo start when "My Location" is missing or far from campus: the entrance farthest from the destination.
    function demoStart(to) {
        const [tx, ty] = toXY(to);
        let best = null;
        let bestDistance = -1;

        state.entrances.forEach((point) => {
            const [x, y] = toXY(point);
            const distance = Math.hypot(x - tx, y - ty);

            if (distance > bestDistance) {
                best = point;
                bestDistance = distance;
            }
        });

        return best && bestDistance > 20 ? best : [to[0] - 0.0008, to[1] - 0.0004];
    }

    // Sample routes so the layout can be built before the backend exists. The UI labels them as demo data.
    function demoRoutes(from, to) {
        const [fx, fy] = toXY(from);
        const [tx, ty] = toXY(to);
        const dx = tx - fx;
        const dy = ty - fy;
        const length = Math.hypot(dx, dy) || 1;
        const nx = -dy / length;
        const ny = dx / length;

        const curve = (bend) =>
            Array.from({ length: 13 }, (_, i) => {
                const t = i / 12;
                const offset = Math.sin(Math.PI * t) * bend;
                return toLL([fx + dx * t + nx * offset, fy + dy * t + ny * offset]);
            });

        const metres = (line) =>
            line.slice(1).reduce((sum, point, i) => {
                const [ax, ay] = toXY(line[i]);
                const [bx, by] = toXY(point);
                return sum + Math.hypot(bx - ax, by - ay);
            }, 0);

        // lower sun -> longer shadows -> more shade, so the numbers react to the time slider
        const low = Math.max(0, 1 - Math.sin(Math.max(currentSun().altitude, 0.05)));
        const make = (line, shade) => ({
            geometry: { type: "LineString", coordinates: line },
            distance_m: metres(line),
            duration_min: metres(line) / 1.3 / 60,
            shade_pct: Math.min(98, shade),
        });

        return {
            shortest: make(curve(length * 0.03), 8 + low * 45),
            shaded: make(curve(-length * 0.2), 55 + low * 40),
        };
    }

    function applyRoute(data, from, to, isDemo = false) {
        showRoutes(data, from, to);
        showStats(data);
        if (el.demoNote) el.demoNote.hidden = !isDemo;
    }

    // Backend contract:  GET {api}/route?start=lng,lat&end=lng,lat&time=HHMM
    //   -> { shortest: {geometry, distance_m, duration_min, shade_pct}, shaded: {...same fields...} }
    async function requestRoute() {
        if (!state.mapReady) return;

        const token = ++routeToken;
        const [from, to] = await Promise.all([
            resolvePoint(el.start.value),
            resolvePoint(el.end.value),
        ]);

        if (token !== routeToken) return;

        if (!to || (!from && !CONFIG.demoRoutes)) {
            clearRoute();
            return;
        }

        const showDemo = () => {
            const start = from && isOnCampus(from) ? from : demoStart(to);
            applyRoute(demoRoutes(start, to), start, to, true);
        };

        // no usable start (e.g. location denied): nothing to ask the backend, so demo mode shows a sample
        if (!from) {
            showDemo();
            return;
        }

        const params = new URLSearchParams({
            start: from.join(","),
            end: to.join(","),
            time: toSlot(state.minutes),
        });

        let data;

        try {
            const response = await fetch(`${CONFIG.api}/route?${params}`);
            if (token !== routeToken) return;

            if (!response.ok) {
                clearRoute();
                return;
            }

            data = await response.json();
        } catch (error) {
            console.warn("Route request failed:", error);
            if (token !== routeToken) return;

            if (CONFIG.demoRoutes) showDemo();
            else clearRoute();
            return;
        }

        if (token !== routeToken) return;

        try {
            applyRoute(data, from, to);
        } catch (error) {
            console.warn("Unexpected route response:", error);
            clearRoute();
        }
    }

    function showRoutes(data, from, to) {
        map.getSource("routes").setData(
            fc([
                {
                    type: "Feature",
                    properties: { kind: "shortest" },
                    geometry: data.shortest.geometry,
                },
                {
                    type: "Feature",
                    properties: { kind: "shaded" },
                    geometry: data.shaded.geometry,
                },
                {
                    type: "Feature",
                    properties: { kind: "point" },
                    geometry: { type: "Point", coordinates: from },
                },
                {
                    type: "Feature",
                    properties: { kind: "point" },
                    geometry: { type: "Point", coordinates: to },
                },
            ])
        );
    }

    function showStats(data) {
        const round = (value) => (Number.isFinite(value) ? Math.round(value) : "—");
        const meters = (value) => (Number.isFinite(value) ? `${Math.round(value)}m` : "—");
        const percent = (value) => (Number.isFinite(value) ? `${Math.round(value)}%` : "—");
        const gain = (value) => (Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${Math.round(value)}%` : "—");

        const stats = {
            "short-dist": meters(data.shortest.distance_m),
            "short-time": round(data.shortest.duration_min),
            "short-shade": percent(data.shortest.shade_pct),
            "shade-dist": meters(data.shaded.distance_m),
            "shade-time": round(data.shaded.duration_min),
            "shade-shade": percent(data.shaded.shade_pct),
            "net-gain": gain(data.shaded.shade_pct - data.shortest.shade_pct),
        };

        Object.entries(stats).forEach(([key, value]) => {
            const node = $(`[data-bind="${key}"]`);
            if (node) node.textContent = value;
        });
    }

    updateTime();
    initMap();
})();