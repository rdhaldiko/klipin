#!/usr/bin/env python3
"""Track the main face (or main moving object) in a clip range of a video.

Outputs a JSON file with a smooth, normalised camera path along one axis.
The render server turns those points into an ffmpeg crop expression.

Usage:
  python render/track.py --input source.mp4 --start 120 --end 170 \
      --out track.json --model models/face_detection_yunet_2023mar.onnx
"""

import argparse
import json
import math
import os
import sys
import urllib.request

import cv2
import numpy as np

YUNET_URL = (
    "https://github.com/opencv/opencv_zoo/raw/main/models/"
    "face_detection_yunet/face_detection_yunet_2023mar.onnx"
)
TARGET_ASPECT = 9.0 / 16.0


def log(message):
    print(message, file=sys.stderr, flush=True)


def ensure_model(path):
    if path and os.path.isfile(path) and os.path.getsize(path) > 10000:
        return path
    if not path:
        return None
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        req = urllib.request.Request(YUNET_URL, headers={"User-Agent": "klipin"})
        with urllib.request.urlopen(req, timeout=45) as response:
            data = response.read()
        if len(data) < 10000:
            return None
        with open(path, "wb") as handle:
            handle.write(data)
        return path
    except Exception as error:  # noqa: BLE001
        log(f"YuNet model unavailable: {error}")
        return None


class FaceFinder:
    def __init__(self, model_path):
        self.yunet = None
        self.haar = None
        if model_path:
            try:
                self.yunet = cv2.FaceDetectorYN.create(
                    model_path, "", (640, 360), 0.6, 0.3, 5000
                )
            except Exception as error:  # noqa: BLE001
                log(f"YuNet init failed: {error}")
                self.yunet = None
        if self.yunet is None:
            cascade = cv2.CascadeClassifier(
                cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
            )
            if not cascade.empty():
                self.haar = cascade
        self.kind = "yunet" if self.yunet is not None else (
            "haar" if self.haar is not None else "none"
        )

    def detect(self, frame):
        """Returns a list of (cx, cy, area, score) in full-frame pixels."""
        height, width = frame.shape[:2]
        if width <= 0 or height <= 0:
            return []
        scale = min(1.0, 960.0 / width)
        if scale < 1.0:
            small = cv2.resize(
                frame,
                (int(round(width * scale)), int(round(height * scale))),
                interpolation=cv2.INTER_AREA,
            )
        else:
            small = frame
        sh, sw = small.shape[:2]
        found = []
        if self.yunet is not None:
            self.yunet.setInputSize((sw, sh))
            try:
                _, faces = self.yunet.detect(small)
            except Exception:  # noqa: BLE001
                faces = None
            if faces is not None:
                for face in faces:
                    x, y, w, h = (float(v) for v in face[:4])
                    score = float(face[-1])
                    if w <= 0 or h <= 0:
                        continue
                    found.append(
                        (
                            (x + w / 2) / scale,
                            (y + h / 2) / scale,
                            (w * h) / (scale * scale),
                            score,
                        )
                    )
        elif self.haar is not None:
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            min_side = max(24, int(sw * 0.04))
            faces = self.haar.detectMultiScale(
                gray, scaleFactor=1.1, minNeighbors=5, minSize=(min_side, min_side)
            )
            for x, y, w, h in faces:
                found.append(
                    (
                        (x + w / 2) / scale,
                        (y + h / 2) / scale,
                        (w * h) / (scale * scale),
                        0.7,
                    )
                )
        return found


def pick_face(faces, width, height, axis, previous):
    """Pick the main face: big enough, close to the previous face."""
    dim = width if axis == "x" else height
    min_area = 0.004 * width * height
    best = None
    best_score = -1.0
    for cx, cy, area, score in faces:
        if area < min_area or score < 0.5:
            continue
        center = cx if axis == "x" else cy
        norm = center / dim
        if previous is None:
            # First face: prefer the biggest face near the middle.
            weight = 1.25 - 0.5 * abs(norm - 0.5)
        else:
            weight = 1.6 - abs(norm - previous)
        value = area * max(0.1, weight) * (0.5 + score)
        if value > best_score:
            best_score = value
            best = norm
    return best


def motion_center(prev_gray, gray, axis):
    """Centroid of changed pixels, normalised along the tracking axis."""
    if prev_gray is None or gray is None or prev_gray.shape != gray.shape:
        return None
    diff = cv2.absdiff(prev_gray, gray)
    _, mask = cv2.threshold(diff, 22, 255, cv2.THRESH_BINARY)
    kernel = np.ones((5, 5), np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel)
    mask = cv2.dilate(mask, kernel, iterations=1)
    total = float(cv2.countNonZero(mask))
    if total < mask.shape[0] * mask.shape[1] * 0.003:
        return None
    moments = cv2.moments(mask, binaryImage=True)
    if moments["m00"] <= 0:
        return None
    height, width = gray.shape[:2]
    if axis == "x":
        return min(1.0, max(0.0, (moments["m10"] / moments["m00"]) / width))
    return min(1.0, max(0.0, (moments["m01"] / moments["m00"]) / height))


def smooth(values, times, tau, pass_back=False):
    """Exponential moving average; a forward+backward pass removes most lag."""
    result = [float(v) for v in values]
    if not result:
        return result
    alpha_forward = 1.0 - math.exp(-(times[1] - times[0]) / tau) if len(times) > 1 else 1.0
    for i in range(1, len(result)):
        dt = max(1e-3, times[i] - times[i - 1])
        alpha = 1.0 - math.exp(-dt / tau)
        result[i] = result[i - 1] + alpha * (result[i] - result[i - 1])
    if pass_back:
        for i in range(len(result) - 2, -1, -1):
            dt = max(1e-3, times[i + 1] - times[i])
            alpha = 1.0 - math.exp(-dt / tau)
            result[i] = result[i + 1] + alpha * (result[i] - result[i + 1])
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--start", type=float, required=True)
    parser.add_argument("--end", type=float, required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="")
    parser.add_argument("--sample-fps", type=float, default=4.0)
    parser.add_argument("--key-fps", type=float, default=2.0)
    parser.add_argument("--smooth", type=float, default=0.4)
    args = parser.parse_args()

    start = max(0.0, args.start)
    end = max(start + 0.05, args.end)
    duration = end - start

    capture = cv2.VideoCapture(args.input)
    if not capture.isOpened():
        log("Cannot open input video")
        return 2
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
    if width <= 0 or height <= 0 or fps <= 0:
        log("Video has no readable dimensions")
        return 2
    if fps > 120:
        fps = 30.0

    # Landscape: follow faces along x. Same applies to vertical sources along y.
    axis = "x" if (width / height) > TARGET_ASPECT else "y"
    dim = width if axis == "x" else height
    if axis == "x":
        crop_dim = min(float(width), height * TARGET_ASPECT)
    else:
        crop_dim = min(float(height), width / TARGET_ASPECT)
    half_crop = (crop_dim / 2.0) / dim
    low, high = half_crop, 1.0 - half_crop

    model_path = ensure_model(args.model) if args.model else None
    finder = FaceFinder(model_path)
    log(f"Tracker: {finder.kind}, axis={axis}, size={width}x{height}")

    start_frame = max(0, int(round(start * fps)))
    step = max(1, int(round(fps / max(0.5, args.sample_fps))))
    total_frames = max(1, int(math.ceil(duration * fps)))
    capture.set(cv2.CAP_PROP_POS_FRAMES, start_frame)
    frame_offset = start_frame / fps - start  # usually slightly negative

    times = []
    raw = []
    kinds = []
    previous = None
    last_face_value = None
    last_face_time = None
    prev_gray = None
    read_index = 0
    sample_index = 0

    while read_index <= total_frames:
        ok, frame = capture.read()
        if not ok or frame is None:
            break
        t = max(0.0, read_index / fps + frame_offset)
        if t > duration + 0.05:
            break
        if read_index % step == 0:
            value = None
            kind = "center"
            faces = finder.detect(frame)
            chosen = pick_face(faces, width, height, axis, previous)
            if chosen is not None:
                value = chosen
                kind = "face"
                last_face_value = chosen
                last_face_time = t
            else:
                gray_small = None
                try:
                    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                    small_w = 160
                    small_h = max(1, int(round(height * (small_w / width))))
                    gray_small = cv2.resize(gray, (small_w, small_h), interpolation=cv2.INTER_AREA)
                except Exception:  # noqa: BLE001
                    gray_small = None
                held = (
                    last_face_value is not None
                    and last_face_time is not None
                    and (t - last_face_time) <= 0.8
                )
                if held:
                    value = last_face_value
                    kind = "hold"
                else:
                    motion = motion_center(prev_gray, gray_small, axis)
                    if motion is not None:
                        value = motion
                        kind = "motion"
                    elif last_face_value is not None:
                        value = last_face_value
                        kind = "hold"
                    elif raw:
                        value = raw[-1]
                        kind = "hold"
                    else:
                        value = 0.5
                        kind = "center"
                prev_gray = gray_small
            if kind in ("face", "motion"):
                previous = value
            times.append(t)
            raw.append(min(1.0, max(0.0, value)))
            kinds.append(kind)
            sample_index += 1
            if sample_index % 8 == 0:
                percent = min(99, int(100 * read_index / total_frames))
                print(f"PROGRESS {percent}", flush=True)
        read_index += 1

    capture.release()
    if not times:
        log("No frames were read")
        return 1

    # Make sure the timeline covers the full clip.
    if times[0] > 0.001:
        times.insert(0, 0.0)
        raw.insert(0, raw[0])
        kinds.insert(0, kinds[0])
    if times[-1] < duration - 0.001:
        times.append(duration)
        raw.append(raw[-1])
        kinds.append(kinds[-1])
    times = np.asarray(times, dtype=np.float64)
    raw = np.asarray(raw, dtype=np.float64)

    # Clamp the camera window so it never leaves the frame, then smooth.
    clamped = np.clip(raw, low, high)
    smoothed = smooth(clamped.tolist(), times.tolist(), max(0.05, args.smooth), pass_back=True)
    # Soften the very first and last values so the camera starts and ends calmly.
    smoothed = np.asarray(smoothed, dtype=np.float64)
    smoothed = np.clip(smoothed, low, high)

    total = len(kinds)
    face_count = sum(1 for k in kinds if k == "face")
    motion_count = sum(1 for k in kinds if k == "motion")
    if face_count >= max(2, total * 0.12):
        tracked_by = "face"
    elif motion_count >= max(2, total * 0.2):
        tracked_by = "motion"
    else:
        tracked_by = "center"

    # Keyframes on a fixed grid for the ffmpeg crop expression.
    key_fps = max(0.5, args.key_fps)
    key_count = max(1, int(math.ceil(duration * key_fps)))
    points = []
    for index in range(key_count + 1):
        t = min(duration, index / key_fps)
        value = float(np.interp(t, times, smoothed))
        points.append([round(t, 3), round(value, 5)])

    result = {
        "axis": axis,
        "width": width,
        "height": height,
        "fps": fps,
        "duration": duration,
        "keyFps": key_fps,
        "trackedBy": tracked_by,
        "faceSamples": face_count,
        "motionSamples": motion_count,
        "totalSamples": total,
        "points": points,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(result, handle)
    print("PROGRESS 100", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
