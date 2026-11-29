'use strict';

function timedRoutePoints(points) {
  const sorted = points.filter(point => Number.isFinite(point.time)).sort((a, b) => a.time - b.time);
  // Use the last observation when several coordinates share the same timestamp.
  return sorted.filter((point, i) => point.time !== sorted[i + 1]?.time);
}

function groundSpeedKnots(a, b) {
  const radians = Math.PI / 180;
  const [lon1, lat1] = a.coordinates;
  const [lon2, lat2] = b.coordinates;
  const h = Math.sin((lat2 - lat1) * radians / 2) ** 2
    + Math.cos(lat1 * radians) * Math.cos(lat2 * radians)
      * Math.sin((lon2 - lon1) * radians / 2) ** 2;
  const distanceMetres = 12742008.8 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
  return distanceMetres / 1852 * 3600 / (b.time - a.time);
}

function recordedValue(point, pattern) {
  const match = point.properties?.description?.match(pattern);
  const value = match ? Number(match[1].replaceAll(',', '')) : NaN;
  return Number.isFinite(value) ? value : null;
}

function recordedSpeed(point) {
  return recordedValue(point, /^\s*Speed\s*:\s*([\d,]+(?:\.\d+)?)\s*(?:kts?|knots?)\b/im);
}

function recordedAltitude(point) {
  return recordedValue(point, /^\s*Altitude\s*:\s*([+-]?[\d,]+(?:\.\d+)?)\s*(?:ft|feet)\b/im);
}

function createRouteProfile(elements) {
  const {canvas, caption, cursor, reading, empty, method} = elements;
  const ctx = canvas.getContext('2d');
  const format = new Intl.NumberFormat('ja-JP', {maximumFractionDigits: 0});
  const utc = new Intl.DateTimeFormat('ja-JP', {timeZone: 'UTC', hourCycle: 'h23',
    hour: '2-digit', minute: '2-digit', second: '2-digit'});
  let samples = [], activeData, plotLeft, plotWidth, ranges, estimatedSpeed;

  function tickBounds(low, high) {
    const target = Math.max(1, (high - low) / 2);
    const magnitude = 10 ** Math.floor(Math.log10(target));
    const step = [1, 2, 5, 10].find(n => n * magnitude >= target) * magnitude;
    const bottom = Math.floor(low / step) * step;
    const top = Math.max(bottom + step, Math.ceil(high / step) * step);
    return {bottom, top, step};
  }

  function nearestSample(time) {
    let low = 0, high = samples.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (samples[mid].time < time) low = mid + 1;
      else high = mid;
    }
    if (low && time - samples[low - 1].time <= samples[low].time - time) return low - 1;
    return low;
  }

  function draw() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!samples.length || !width || !height) return;
    const scale = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * scale), pixelHeight = Math.round(height * scale);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';

    const first = samples[0].time, last = samples.at(-1).time;
    const altitude = tickBounds(ranges.minAltitude, ranges.maxAltitude);
    const speed = tickBounds(0, ranges.maxSpeed);
    plotLeft = Math.ceil(Math.max(...[altitude.bottom, altitude.top, speed.top]
      .map(value => ctx.measureText(format.format(value)).width))) + 10;
    plotWidth = Math.max(1, width - plotLeft - 8);
    const x = time => plotLeft + (last === first ? plotWidth / 2 : (time - first) / (last - first) * plotWidth);
    const plotHeight = (height - 82) / 2;
    const index = Number(cursor.value);
    const active = samples[index];

    function panel(label, color, bounds, top, feature) {
      const {bottom, top: maximum, step} = bounds;
      const y = value => top + (maximum - value) * plotHeight / (maximum - bottom);
      ctx.textAlign = 'left';
      ctx.fillStyle = color;
      ctx.fillText(label, plotLeft, top - 12);
      ctx.textAlign = 'right';
      for (let tick = 0; tick < 6 && bottom + tick * step <= maximum; tick++) {
        const value = bottom + tick * step;
        const line = y(value);
        ctx.strokeStyle = '#d9e1ea';
        ctx.beginPath(); ctx.moveTo(plotLeft, line); ctx.lineTo(plotLeft + plotWidth, line); ctx.stroke();
        ctx.fillStyle = '#4b5d70';
        ctx.fillText(format.format(value), plotLeft - 5, line);
      }
      ctx.strokeStyle = '#8393a5';
      ctx.beginPath(); ctx.moveTo(x(active.time), top); ctx.lineTo(x(active.time), top + plotHeight); ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (feature === 'speed' && estimatedSpeed) {
        for (let i = 0; i < samples.length - 1; i++) {
          const sample = samples[i];
          const start = x(sample.time), end = x(samples[i + 1].time);
          ctx.moveTo(start, y(sample.speed)); ctx.lineTo(end, y(sample.speed));
        }
      } else {
        let previous = false;
        for (const sample of samples) {
          const value = sample[feature];
          if (value != null) {
            if (previous) ctx.lineTo(x(sample.time), y(value));
            else ctx.moveTo(x(sample.time), y(value));
          }
          previous = value != null;
        }
      }
      ctx.stroke();
      ctx.lineWidth = 1;
      const activeValue = active[feature];
      if (activeValue != null) {
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x(active.time), y(activeValue), 3, 0, Math.PI * 2); ctx.fill();
      }
    }

    panel('高度 (ft)', '#225b94', altitude, 24, 'altitude');
    panel('速さ (kt)', '#a04419', speed, 52 + plotHeight, 'speed');
    ctx.fillStyle = '#4b5d70';
    ctx.textAlign = 'left';
    ctx.fillText(utc.format(first * 1000), plotLeft, height - 12);
    if (plotWidth >= 195 && first !== last) {
      ctx.textAlign = 'center';
      ctx.fillText(utc.format((first + last) * 500), plotLeft + plotWidth / 2, height - 12);
    }
    if (last !== first) {
      ctx.textAlign = 'right';
      ctx.fillText(utc.format(last * 1000), plotLeft + plotWidth, height - 12);
    }
  }

  function select(index) {
    cursor.value = String(index);
    const sample = samples[index];
    const speed = sample.speed ?? (estimatedSpeed ? samples[index - 1]?.speed : null);
    reading.textContent = new Date(sample.time * 1000).toISOString().slice(0, 19).replace('T', ' ')
      + ` UTC · ${format.format(sample.altitude)} ft · ${speed == null ? '速さのデータなし' : format.format(speed) + ' kt'}`;
    cursor.setAttribute('aria-valuetext', reading.textContent);
    draw();
  }

  cursor.addEventListener('input', () => select(Number(cursor.value)));
  canvas.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || samples.length < 2) return;
    const offset = event.clientX - canvas.getBoundingClientRect().left;
    const fraction = Math.max(0, Math.min(1, (offset - plotLeft) / plotWidth));
    const first = samples[0].time;
    const index = nearestSample(first + fraction * (samples.at(-1).time - first));
    if (index !== Number(cursor.value)) select(index);
  });
  new ResizeObserver(draw).observe(canvas);

  return {
    show(route, time) {
      caption.textContent = route.summary.filename;
      if (activeData !== route.data) {
        activeData = route.data;
        const timed = timedRoutePoints(route.data.points);
        const speeds = timed.map(recordedSpeed);
        estimatedSpeed = !speeds.some(speed => speed != null) && timed.length > 1;
        ranges = {minAltitude: Infinity, maxAltitude: -Infinity, maxSpeed: 0};
        samples = timed.map((point, i) => {
          const altitude = recordedAltitude(point) ?? point.coordinates[2] / 0.3048;
          const speed = estimatedSpeed && i + 1 < timed.length
            ? groundSpeedKnots(point, timed[i + 1]) : speeds[i];
          ranges.minAltitude = Math.min(ranges.minAltitude, altitude);
          ranges.maxAltitude = Math.max(ranges.maxAltitude, altitude);
          ranges.maxSpeed = Math.max(ranges.maxSpeed, speed ?? 0);
          return {time: point.time, altitude, speed};
        });
      }
      empty.hidden = samples.length > 0;
      canvas.hidden = reading.hidden = !samples.length;
      cursor.hidden = samples.length < 2;
      method.hidden = !samples.length;
      method.textContent = estimatedSpeed ? '速さは地点間の距離と時間から推定した対地速度です。'
        : samples.some(sample => sample.speed != null) ? '速さは KML の記録値です。'
          : '速さの記録がありません。';
      if (!samples.length) return;
      cursor.max = String(samples.length - 1);
      select(Number.isFinite(time) ? nearestSample(time) : 0);
    },
  };
}
