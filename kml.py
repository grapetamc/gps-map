"""Small, dependency-free KML/KMZ reader for flight and travel tracks."""
import collections
import datetime as dt
import html
from html.parser import HTMLParser
import io
import math
import re
import zipfile
import xml.etree.ElementTree as ET

MAX_BYTES = 100 * 1024 * 1024


def local(tag):
    return tag.rsplit('}', 1)[-1]


def child(node, tag):
    return next((e for e in node if local(e.tag) == tag), None)


def text(node, tag, default=''):
    e = child(node, tag)
    return ''.join(e.itertext()).strip() if e is not None else default


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)

    def handle_starttag(self, tag, attrs):
        if tag in ('br', 'div', 'p', 'tr'):
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in ('div', 'p', 'tr'):
            self.parts.append('\n')


def plain(value):
    parser = PlainText()
    parser.feed(value)
    return '\n'.join(line.strip() for line in ''.join(parser.parts).splitlines() if line.strip())


def parse_coords(value, space=False):
    result = []
    chunks = [value] if space else value.split()
    for token in chunks:
        try:
            numbers = [float(n) for n in (token.split() if space else token.split(','))]
            if len(numbers) < 2:
                continue
            lon, lat = numbers[:2]
            alt = numbers[2] if len(numbers) > 2 else 0
            if not all(math.isfinite(n) for n in (lon, lat, alt)):
                continue
            if not -180 <= lon <= 180 or not -90 <= lat <= 90:
                continue
            result.append([lon, lat, alt])
        except ValueError:
            continue
    return result


def distance_km(coords):
    total = 0
    for a, b in zip(coords, coords[1:]):
        la, lb = math.radians(a[1]), math.radians(b[1])
        h = math.sin((lb - la) / 2) ** 2 + math.cos(la) * math.cos(lb) * math.sin(math.radians(b[0] - a[0]) / 2) ** 2
        total += 12742.0088 * math.asin(math.sqrt(min(1, h)))
    return total


def color(value):
    value = value.strip().lstrip('#')
    if re.fullmatch(r'[\da-fA-F]{8}', value):
        return '#' + value[6:8] + value[4:6] + value[2:4], int(value[:2], 16) / 255
    return '#ff258c', 1


def timestamp(value):
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.timestamp()
    except (ValueError, OverflowError):
        return None


def read_kml(raw, filename):
    """Return a JSON-safe route. Unsupported geometry is reported, never fetched."""
    if len(raw) > MAX_BYTES:
        raise ValueError('1ファイルのサイズは100 MiB以下にしてください。')
    source = raw
    if filename.lower().endswith('.kmz'):
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                entries = [i for i in archive.infolist() if i.filename.lower().endswith('.kml')]
                if not entries:
                    raise ValueError('KMZ内にKMLがありません。')
                if len(entries) != 1:
                    raise ValueError('複数KML入りのKMZです。各KMLを取り出して個別に読み込んでください。')
                entry = entries[0]
                if entry.file_size > MAX_BYTES:
                    raise ValueError('展開後のKMLが100 MiBを超えています。')
                with archive.open(entry) as stream:
                    source = stream.read(MAX_BYTES + 1)
                if len(source) > MAX_BYTES:
                    raise ValueError('展開後のKMLが100 MiBを超えています。')
        except (zipfile.BadZipFile, RuntimeError) as exc:
            raise ValueError('KMZを開けません。暗号化されていない正しいKMZか確認してください。') from exc
    # Reject DTDs in UTF-8 and UTF-16 input; do not resolve network resources.
    if b'<!DOCTYPE' in source.replace(b'\x00', b'').upper():
        raise ValueError('DOCTYPEを含むXMLには対応していません。')
    try:
        root = ET.fromstring(source)
    except ET.ParseError as exc:
        raise ValueError(f'KMLのXMLが不正です: {exc}') from exc
    if local(root.tag) != 'kml':
        raise ValueError('KML形式のファイルを選択してください。')

    styles = {e.get('id'): e for e in root.iter() if local(e.tag) in ('Style', 'StyleMap') and e.get('id')}

    def resolve_style(ref, seen=None):
        seen = set() if seen is None else seen
        if not ref.startswith('#') or ref in seen:
            return None
        seen.add(ref)
        e = styles.get(ref[1:])
        if e is not None and local(e.tag) == 'StyleMap':
            pair = next((p for p in e if text(p, 'key') == 'normal'), None)
            if pair is None:
                return None
            inline = child(pair, 'Style')
            return inline if inline is not None else resolve_style(text(pair, 'styleUrl'), seen)
        return e

    def line_style(pm):
        result = {'color': '#ff258c', 'opacity': 1, 'width': 2}
        for st in (resolve_style(text(pm, 'styleUrl')), child(pm, 'Style')):
            if st is None:
                continue
            ls = child(st, 'LineStyle')
            if ls is not None:
                if text(ls, 'color'):
                    result['color'], result['opacity'] = color(text(ls, 'color'))
                try:
                    result['width'] = max(1, min(12, float(text(ls, 'width', '2'))))
                except ValueError:
                    pass
        return result

    lines, points = [], []
    skipped = collections.Counter()
    placemarks = 0
    vertices = 0
    bounds = [180, 90, -180, -90]

    def add_bounds(coords):
        nonlocal vertices
        vertices += len(coords)
        for lon, lat, _ in coords:
            bounds[0] = min(bounds[0], lon)
            bounds[1] = min(bounds[1], lat)
            bounds[2] = max(bounds[2], lon)
            bounds[3] = max(bounds[3], lat)

    def walk(node, folders=()):
        nonlocal placemarks
        tag = local(node.tag)
        if tag == 'Folder':
            folders = folders + (text(node, 'name', 'Folder'),)
        if tag != 'Placemark':
            for e in node:
                if local(e.tag) in ('Document', 'Folder', 'Placemark'):
                    walk(e, folders)
            return
        placemarks += 1
        description = plain(text(node, 'description'))
        stamp = child(node, 'TimeStamp')
        when = text(stamp, 'when') if stamp is not None else ''
        props = {'name': text(node, 'name', f'Item {placemarks}'), 'description': description,
                 'folder': ' / '.join(folders), 'when': when}
        ext = child(node, 'ExtendedData')
        if ext is not None:
            props['attributes'] = {
                e.get('name', ''): text(e, 'value') if local(e.tag) == 'Data' else ''.join(e.itertext()).strip()
                for e in ext.iter() if local(e.tag) in ('Data', 'SimpleData')
            }
        style = line_style(node)
        for e in node.iter():
            geometry = local(e.tag)
            if geometry in ('Polygon', 'Model'):
                skipped[geometry] += 1
            if geometry in ('Point', 'LineString'):
                coords = parse_coords(text(e, 'coordinates'))
                if not coords or (geometry == 'LineString' and len(coords) < 2):
                    skipped['invalid ' + geometry] += 1
                    continue
                add_bounds(coords)
                mode = text(e, 'altitudeMode', 'clampToGround')
                if geometry == 'Point':
                    points.append({'coordinates': coords[0], 'properties': props,
                                   'time': timestamp(when), 'altitudeMode': mode})
                else:
                    lines.append({'coordinates': coords, 'properties': props, 'style': style,
                                  'altitudeMode': mode})
            elif geometry == 'Track':
                coords, whens = [], []
                for c in e:
                    if local(c.tag) == 'when':
                        whens.append((c.text or '').strip())
                    elif local(c.tag) == 'coord':
                        coords.append(parse_coords(c.text or '', space=True))
                valid = []
                for i, values in enumerate(coords):
                    if not values:
                        continue
                    c = values[0]
                    valid.append(c)
                    t = whens[i] if i < len(whens) else ''
                    points.append({'coordinates': c, 'properties': dict(props, when=t),
                                   'time': timestamp(t), 'altitudeMode': text(e, 'altitudeMode', 'absolute')})
                if len(valid) >= 2:
                    lines.append({'coordinates': valid, 'properties': props, 'style': style,
                                  'altitudeMode': text(e, 'altitudeMode', 'absolute')})
                add_bounds(valid)

    walk(root)
    for e in root.iter():
        if local(e.tag) in ('NetworkLink', 'GroundOverlay', 'ScreenOverlay'):
            skipped[local(e.tag)] += 1
    if not lines and not points:
        raise ValueError('対応する位置点・経路がありません。Point、LineString、gx:Trackに対応しています。')
    timed = [p['time'] for p in points if p['time'] is not None]
    doc = next((e for e in root if local(e.tag) == 'Document'), root)
    dominant = collections.Counter(s['style']['color'] for s in lines)
    length = sum(distance_km(e['coordinates']) for e in lines)
    summary = {
        'name': text(doc, 'name', filename), 'filename': filename, 'placemarks': placemarks,
        'line_count': len(lines), 'point_count': len(points), 'vertices': vertices,
        'distance_km': round(length, 3), 'bounds': bounds,
        'color': dominant.most_common(1)[0][0] if dominant else '#ff258c',
        'start': min(timed) if timed else None, 'end': max(timed) if timed else None,
        'warnings': [f'{key}: {value}件は未対応または無効のため表示しません。' for key, value in skipped.items()],
    }
    return {'summary': summary, 'lines': lines, 'points': points}


def geojson(route):
    features = []
    for kind, items in (('LineString', route['lines']), ('Point', route['points'])):
        for item in items:
            props = dict(item['properties'], source=route['summary']['filename'], altitudeMode=item['altitudeMode'])
            if 'style' in item:
                props.update(item['style'])
            features.append({'type': 'Feature', 'geometry': {'type': kind, 'coordinates': item['coordinates']},
                             'properties': props})
    return {'type': 'FeatureCollection', 'features': features}
