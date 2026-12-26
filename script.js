/**
 * Hệ thống Quét mã QR & Đếm số lượng
 * Trải nghiệm: Nhấn Icon QR -> Bật Camera Full Màn Hình -> Quét xong hiện Thông Báo To & Tắt Camera -> Lặp lại
 */

// --- KHỞI TẠO BIẾN TRẠNG THÁI ---
const APP_VERSION = 'v2.0';
const APP_UPDATED_AT = '26/12/2026 14:02';
const STORAGE_KEY = 'qr_counter_data_v1';
const PREFERRED_CAM_KEY = 'qr_counter_preferred_camera_id';
const CAM_PERMISSION_GRANTED_KEY = 'qr_counter_cam_permission_granted';
let qrRecords = {}; // Format: { "nội dung QR": số lượng }
let isScanning = false;
let isProcessingScan = false;
let currentCameraFacing = 'environment'; // 'environment' (sau) hoặc 'user' (trước)

// Quản lý bộ quét ZXing-WASM (C++ WebAssembly) siêu nhanh
let activeMediaStream = null;
let scanRafId = null;
let scanCanvas = null;
let scanCtx = null;
let scanFrameCount = 0;
let lastDecodeMs = 0;
let wasmPreloaded = false;
const ZXING_READER_OPTIONS = {
  formats: ['QRCode'],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  maxNumberOfSymbols: 1
};

function preloadZXingWasm() {
  if (wasmPreloaded || typeof ZXingWASM === 'undefined') return;
  wasmPreloaded = true;
  try {
    if (typeof ZXingWASM.prepareZXingModule === 'function') {
      ZXingWASM.prepareZXingModule({ fireImmediately: true });
    }
  } catch (e) {
    console.warn('Preload ZXingWASM:', e);
  }
}

// Quản lý modal sửa, modal xác nhận & danh sách đang hiển thị
let currentEditingKey = null;
let currentDisplayKeys = [];
let pendingConfirmAction = null;

// --- KHỞI TẠO AUDIO CONTEXT ĐỂ MỞ KHÓA ÂM THANH TRÊN IOS/ANDROID ---
let sharedAudioCtx = null;

function unlockAudioOnMobile() {
  try {
    if (!sharedAudioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        sharedAudioCtx = new AudioCtx();
      }
    }
    if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume();
    }
  } catch (e) {
    console.warn('Không thể khởi tạo AudioContext trước:', e);
  }
}

// --- PHÁT ÂM THANH BÍP CỰC TO VÀ RÕ TRÊN MỌI THIẾT BỊ ---
function playBeepSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }

    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume();
    }

    const ctx = sharedAudioCtx;
    const now = ctx.currentTime;

    // Tầng âm 1: Sóng vuông (Square wave) có độ đanh và âm lượng vang cực lớn như máy quét siêu thị
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'square';
    osc1.frequency.setValueAtTime(1400, now); // 1400Hz (tiếng đanh vang)
    gain1.gain.setValueAtTime(0.8, now); // Max volume 80%
    gain1.gain.linearRampToValueAtTime(0.01, now + 0.22);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);

    // Tầng âm 2: Sóng sin phụ trợ tạo độ dày tiếng (1800Hz)
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1800, now);
    gain2.gain.setValueAtTime(0.5, now);
    gain2.gain.linearRampToValueAtTime(0.01, now + 0.22);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);

    osc1.start(now);
    osc1.stop(now + 0.22);
    osc2.start(now);
    osc2.stop(now + 0.22);

    // Tùy chọn rung máy (Haptic Feedback) trên điện thoại Android
    if (navigator.vibrate) {
      navigator.vibrate([100, 50, 100]);
    }
  } catch (e) {
    console.warn('Lỗi khi phát âm thanh:', e);
  }
}

// --- PHÁT ÂM THANH CẢNH BÁO / TỪ CHỐI (KHI QUÉT PHẢI LINK/URL) ---
function playErrorSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }

    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume();
    }

    const ctx = sharedAudioCtx;
    const now = ctx.currentTime;

    // Âm thanh báo lỗi 2 hồi trầm dứt khoát (boop - boop)
    const playTone = (startOffset, freq) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.7, now + startOffset);
      gain.gain.linearRampToValueAtTime(0.01, now + startOffset + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + 0.16);
    };

    playTone(0, 300);
    playTone(0.2, 220);

    // Rung cảnh báo dài
    if (navigator.vibrate) {
      navigator.vibrate([200, 100, 200]);
    }
  } catch (e) {
    console.warn('Lỗi khi phát âm thanh cảnh báo:', e);
  }
}

// --- QUẢN LÝ LOCALSTORAGE ---
function loadData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        qrRecords = parsed;
      }
    }
  } catch (e) {
    console.error('Không thể đọc dữ liệu từ LocalStorage:', e);
    qrRecords = {};
  }
  renderTable();
}

function saveData() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(qrRecords));
  } catch (e) {
    console.error('Lỗi khi lưu LocalStorage:', e);
    alert('Không thể lưu vào bộ nhớ trình duyệt.');
  }
}

// --- BẬT / TẮT CAMERA FULLSCREEN ---
function showCamAlert(messageHtml) {
  const alertEl = document.getElementById('camAlert');
  if (alertEl) {
    alertEl.innerHTML = messageHtml;
    alertEl.classList.remove('d-none');
  }
}

function hideCamAlert() {
  const alertEl = document.getElementById('camAlert');
  if (alertEl) {
    alertEl.classList.add('d-none');
    alertEl.innerHTML = '';
  }
}

// Biến interval debug
let debugInterval = null;

// --- HÀM CẬP NHẬT CHẨN ĐOÁN CAMERA (DIAGNOSTIC / DEBUG) ---
function updateDebugInfo(extraError = null) {
  const contentEl = document.getElementById('debugContent');
  if (!contentEl) return;

  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const userAgent = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  let streamInfo = 'Không có stream';
  let trackInfo = 'Không có track';
  const videoEl = document.getElementById('cameraVideo');

  if (videoEl && videoEl.srcObject) {
    const stream = videoEl.srcObject;
    const tracks = stream.getVideoTracks();
    if (tracks.length > 0) {
      const t = tracks[0];
      const settings = t.getSettings ? t.getSettings() : {};
      streamInfo = `Stream active: ${stream.active}, Tracks: ${tracks.length}`;
      trackInfo = `Track readyState: ${t.readyState}, enabled: ${t.enabled}, muted: ${t.muted}, label: ${t.label || 'N/A'}\nSettings: ${settings.width || 0}x${settings.height || 0} @ ${settings.frameRate || 0}fps`;
    }
  }

  let videoDetail = 'Chưa tìm thấy thẻ <video>';
  if (videoEl) {
    videoDetail = `Video readyState: ${videoEl.readyState} (HAVE_ENOUGH_DATA=${videoEl.HAVE_ENOUGH_DATA})\n` +
      `Kích thước: ${videoEl.videoWidth}x${videoEl.videoHeight} (client: ${videoEl.clientWidth}x${videoEl.clientHeight})\n` +
      `Paused: ${videoEl.paused}, Muted: ${videoEl.muted}, PlaysInline: ${videoEl.playsInline || videoEl.getAttribute('playsinline')}\n` +
      `CSS display: ${window.getComputedStyle(videoEl).display}, visibility: ${window.getComputedStyle(videoEl).visibility}`;
  }

  contentEl.textContent =
    `⚡ ENGINE QUÉT:\n` +
    `- ZXing-WASM (C++ WebAssembly): ${typeof ZXingWASM !== 'undefined' ? 'Sẵn sàng' : 'Chưa tải'}\n` +
    `- Thời gian giải mã khung hình gần nhất: ${lastDecodeMs.toFixed(1)} ms\n\n` +
    `📱 MÔI TRƯỜNG:\n` +
    `- PWA Standalone: ${isStandalone}\n` +
    `- iOS Device: ${isIOS}\n` +
    `- HTTPS / Secure: ${window.isSecureContext}\n\n` +
    `🎥 STREAM & TRACK:\n` +
    `- ${streamInfo}\n` +
    `- ${trackInfo}\n\n` +
    `📺 HTML VIDEO ELEMENT:\n` +
    `${videoDetail}\n\n` +
    (extraError ? `⚠️ LỖI GẦN NHẤT:\n${extraError}` : `✅ Không có lỗi`);
}

// Hàm đảm bảo thẻ video luôn có đủ playsinline, muted, autoplay và được play()
function enforceVideoPlayback() {
  const video = document.getElementById('cameraVideo');
  if (!video) return;

  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');
  video.setAttribute('muted', 'true');
  video.setAttribute('autoplay', 'true');
  video.muted = true;
  video.playsInline = true;

  if (isScanning && video.paused && video.srcObject) {
    video.play().catch(e => {
      console.warn('Lỗi khi ép video.play():', e);
      updateDebugInfo('Lỗi video.play(): ' + (e.message || e));
    });
  }

  const debugPanel = document.getElementById('debugPanel');
  if (debugPanel && !debugPanel.classList.contains('d-none')) {
    updateDebugInfo();
  }
}

function stopMediaStream() {
  if (activeMediaStream) {
    activeMediaStream.getTracks().forEach(track => {
      try {
        track.stop();
      } catch (_) { }
    });
    activeMediaStream = null;
  }
  const video = document.getElementById('cameraVideo');
  if (video) {
    video.srcObject = null;
  }
}

function hasLiveVideoStream() {
  if (!activeMediaStream || !activeMediaStream.active) return false;
  const tracks = activeMediaStream.getVideoTracks();
  return tracks.length > 0 && tracks[0].readyState === 'live';
}

// Vòng lặp nhận diện QR siêu tốc bằng ZXing-WASM (không chồng chéo khung hình)
function startScanLoop() {
  if (scanRafId) {
    cancelAnimationFrame(scanRafId);
    scanRafId = null;
  }

  if (!scanCanvas) {
    scanCanvas = document.createElement('canvas');
    scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
  }

  const video = document.getElementById('cameraVideo');
  let lastAttemptAt = 0;
  let isDecodingFrame = false;

  const tick = (now) => {
    if (!isScanning || isProcessingScan) {
      scanRafId = null;
      return;
    }

    scanRafId = requestAnimationFrame(tick);

    // Tối đa ~25 lần giải mã/giây và không bao giờ chạy chồng 2 lần giải mã cùng lúc
    if (isDecodingFrame || now - lastAttemptAt < 40) return;
    if (!video || video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return;
    if (typeof ZXingWASM === 'undefined') return;

    isDecodingFrame = true;
    lastAttemptAt = now;
    scanFrameCount++;

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    // 3/4 khung hình quét vùng trung tâm (tốc độ cực nhanh), 1/4 khung hình quét toàn khung (bắt mã lệch tâm)
    const scanFullFrame = (scanFrameCount % 4 === 0);
    let sx = 0, sy = 0, sw = vw, sh = vh;
    let dw, dh;
    const maxDim = 640;

    if (scanFullFrame) {
      const scale = Math.min(1, maxDim / Math.max(vw, vh));
      dw = Math.max(1, Math.round(vw * scale));
      dh = Math.max(1, Math.round(vh * scale));
    } else {
      const cropSize = Math.floor(Math.min(vw, vh) * 0.78);
      sx = Math.floor((vw - cropSize) / 2);
      sy = Math.floor((vh - cropSize) / 2);
      sw = cropSize;
      sh = cropSize;
      const targetSize = Math.min(maxDim, cropSize);
      dw = targetSize;
      dh = targetSize;
    }

    if (scanCanvas.width !== dw || scanCanvas.height !== dh) {
      scanCanvas.width = dw;
      scanCanvas.height = dh;
    }

    scanCtx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
    const imageData = scanCtx.getImageData(0, 0, dw, dh);
    const t0 = performance.now();

    ZXingWASM.readBarcodes(imageData, ZXING_READER_OPTIONS)
      .then((results) => {
        lastDecodeMs = performance.now() - t0;
        if (!isScanning || isProcessingScan) return;
        if (results && results.length > 0 && results[0].text) {
          handleScanSuccess(results[0].text);
        }
      })
      .catch((err) => {
        console.warn('ZXingWASM decode error:', err);
      })
      .finally(() => {
        isDecodingFrame = false;
      });
  };

  scanRafId = requestAnimationFrame(tick);
}

async function closeScannerFullscreen(pauseOnly = true) {
  isScanning = false;

  if (scanRafId) {
    cancelAnimationFrame(scanRafId);
    scanRafId = null;
  }

  if (debugInterval) {
    clearInterval(debugInterval);
    debugInterval = null;
  }

  const video = document.getElementById('cameraVideo');
  if (pauseOnly) {
    // Giữ nguyên luồng camera để mở lại 0ms và không bao giờ hỏi lại quyền trên iOS Safari
    if (video && !video.paused) {
      try {
        video.pause();
      } catch (_) { }
    }
  } else {
    stopMediaStream();
  }

  document.getElementById('cameraFullscreenModal').classList.add('d-none');
  hideCamAlert();
}

async function openScannerFullscreen() {
  closeResultModal();
  hideCamAlert();
  preloadZXingWasm();

  const modal = document.getElementById('cameraFullscreenModal');
  modal.classList.remove('d-none');

  if (!debugInterval) {
    debugInterval = setInterval(() => {
      enforceVideoPlayback();
    }, 1000);
  }

  isProcessingScan = false;
  const video = document.getElementById('cameraVideo');

  // 1. TỐI ƯU CỰC ĐỘ: Nếu luồng camera vẫn đang sống -> bật lại 0ms, 0 popup hỏi quyền
  if (hasLiveVideoStream() && video) {
    try {
      if (video.srcObject !== activeMediaStream) {
        video.srcObject = activeMediaStream;
      }
      isScanning = true;
      await video.play();
      startScanLoop();
      setTimeout(enforceVideoPlayback, 100);
      return;
    } catch (e) {
      console.warn('Không thể resume stream cũ, khởi tạo lại:', e);
      stopMediaStream();
    }
  }

  try {
    if (typeof ZXingWASM === 'undefined') {
      throw new Error('Thư viện quét mã ZXing-WASM chưa được tải. Hãy kiểm tra kết nối mạng.');
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ truy cập Camera (cần mở qua HTTPS).');
    }

    stopMediaStream();

    let stream = null;
    const savedCameraId = localStorage.getItem(PREFERRED_CAM_KEY);

    // 2. Thử mở camera phần cứng đã lưu trước đó (nếu đúng hướng camera sau)
    if (savedCameraId && currentCameraFacing === 'environment') {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            deviceId: { exact: savedCameraId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 }
          }
        });
      } catch (savedErr) {
        console.warn('Không mở được camera đã lưu, chuyển sang facingMode:', savedErr);
        localStorage.removeItem(PREFERRED_CAM_KEY);
      }
    }

    // 3. Mở theo facingMode (HD 720p sắc nét và tối ưu hiệu năng)
    if (!stream) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: currentCameraFacing },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 }
          }
        });
      } catch (facingErr) {
        console.warn('Fallback sang cấu hình camera cơ bản:', facingErr);
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: true
        });
      }
    }

    activeMediaStream = stream;

    // Lưu ID camera sau & bật lấy nét liên tục (continuous autofocus) nếu thiết bị hỗ trợ
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      try {
        const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
        if (settings.deviceId && currentCameraFacing === 'environment') {
          localStorage.setItem(PREFERRED_CAM_KEY, settings.deviceId);
        }
        const capabilities = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
        if (capabilities.focusMode && capabilities.focusMode.includes('continuous')) {
          await videoTrack.applyConstraints({
            advanced: [{ focusMode: 'continuous' }]
          });
        }
      } catch (focusErr) {
        console.warn('Thiết bị không hỗ trợ focusMode tùy chỉnh:', focusErr);
      }
    }

    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();

    localStorage.setItem(CAM_PERMISSION_GRANTED_KEY, 'true');
    isScanning = true;
    startScanLoop();

    setTimeout(enforceVideoPlayback, 100);
    setTimeout(enforceVideoPlayback, 400);
  } catch (err) {
    console.error('Lỗi khi mở camera:', err);
    isScanning = false;
    updateDebugInfo(err.message || err);

    let msg = '<strong>Không thể mở Camera:</strong><br>';
    if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
      msg += 'Quyền Camera chưa được cấp "Luôn cho phép".<br><br>' +
        '👉 <strong>Cài đặt 1 lần để không bao giờ hỏi lại:</strong><br>' +
        '- <strong>Trên iPhone/iPad:</strong> Vào <i>Cài đặt > Safari > Camera</i> > chọn <b>Cho phép (Allow)</b>.<br>' +
        '- <strong>Trên Android/Chrome:</strong> Bấm vào biểu tượng ổ khóa 🔒 trên thanh địa chỉ > <i>Quyền / Quyền trang web > Máy ảnh</i> > chọn <b>Cho phép</b>.';
    } else {
      msg += (err.message || err);
    }
    showCamAlert(msg);
  }
}

async function switchCamera() {
  currentCameraFacing = currentCameraFacing === 'environment' ? 'user' : 'environment';
  localStorage.removeItem(PREFERRED_CAM_KEY);
  const wasActive = isScanning || hasLiveVideoStream();
  stopMediaStream();
  if (wasActive) {
    await openScannerFullscreen();
  }
}

// Hàm kiểm tra chuỗi có phải là đường dẫn (URL / link) hay không
function isUrl(string) {
  if (!string || typeof string !== 'string') return false;
  const trimmed = string.trim();
  if (!trimmed) return false;

  // 1. Bắt bất kỳ chuỗi nào chứa protocol web/link phổ biến (kể cả nằm trong câu dài)
  if (/(?:https?:\/\/|ftp:\/\/|file:\/\/|mailto:|tel:|www\.)/i.test(trimmed)) {
    return true;
  }

  // 2. Bắt domain trần không có http:// (vd: bit.ly/abc, shopee.vn/sp, zalo.me/123, google.com?a=1)
  // Chỉ khớp đuôi tên miền phổ biến để tránh chặn nhầm mã sản phẩm như "SP.01" hay "ABC.XL"
  const commonTlds = 'com|vn|net|org|io|co|me|ly|be|gl|gg|tv|info|biz|edu|gov|app|dev|xyz|site|online|store|shop|page|link|click|to|cc|uk|us|jp|kr|cn|de|fr|asia|pro|tech|cloud';
  const bareDomainRegex = new RegExp(
    `^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${commonTlds})(?:\\.[a-z]{2})?(?:[/?#].*)?$`,
    'i'
  );
  if (bareDomainRegex.test(trimmed)) {
    return true;
  }

  // 3. Dự phòng kiểm tra bằng URL API
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ftp:';
  } catch (_) {
    return false;
  }
}

// --- XỬ LÝ KHI QUÉT THÀNH CÔNG ---
async function handleScanSuccess(decodedText) {
  // Khóa đồng bộ để tránh cộng dồn 2-3 lần trong 1 lần quét ở FPS cao
  if (isProcessingScan) return;
  isProcessingScan = true;

  // Lập tức dừng và tắt camera toàn màn hình
  await closeScannerFullscreen();

  const qrKey = String(decodedText).trim();
  if (!qrKey) {
    isProcessingScan = false;
    return;
  }

  // Kiểm tra nếu dữ liệu quét được là đường dẫn (URL / https://) thì tự động thông báo đỏ và loại bỏ
  if (isUrl(qrKey)) {
    playErrorSound();
    showRejectedModal(qrKey, 'Đường dẫn (URL/Link) không được chấp nhận');
    return;
  }

  let isNew = false;

  if (Object.prototype.hasOwnProperty.call(qrRecords, qrKey)) {
    qrRecords[qrKey] += 1;
  } else {
    qrRecords[qrKey] = 1;
    isNew = true;
  }

  // Lưu ngay vào LocalStorage
  saveData();

  // Cập nhật âm thanh & bảng
  playBeepSound();
  renderTable();
  updateRecentScanDisplay(qrKey, isNew, qrRecords[qrKey]);

  // HIỂN THỊ POPUP THÔNG BÁO TO THÀNH CÔNG
  showResultModal(qrKey, isNew, qrRecords[qrKey]);
}

function updateRecentScanDisplay(code, isNew, count) {
  const codeEl = document.getElementById('recentScanCode');
  const badgeEl = document.getElementById('recentScanBadge');

  if (codeEl && badgeEl) {
    codeEl.textContent = code;
    badgeEl.textContent = isNew ? 'Mã mới (x1)' : `Lặp lại (x${count})`;
    badgeEl.className = `recent-badge ${isNew ? 'new' : 'repeat'}`;
  }
}

// --- POPUP THÔNG BÁO TO KHI BỊ LOẠI BỎ (ĐỎ) ---
function showRejectedModal(code, reason) {
  const resultModal = document.getElementById('scanResultModal');
  const cardEl = document.getElementById('modalResultCard');
  const iconEl = document.getElementById('modalResultIcon');
  const iconSuccess = document.getElementById('modalIconSuccess');
  const iconError = document.getElementById('modalIconError');
  const titleEl = document.getElementById('modalResultTitle');
  const labelEl = document.getElementById('modalResultLabel');
  const textEl = document.getElementById('modalResultText');
  const statusEl = document.getElementById('modalResultStatus');
  const countWrapper = document.getElementById('modalResultCountWrapper');

  if (cardEl) cardEl.classList.add('is-rejected');
  if (iconEl) iconEl.classList.add('error');
  if (iconSuccess) iconSuccess.classList.add('d-none');
  if (iconError) iconError.classList.remove('d-none');

  if (titleEl) {
    titleEl.textContent = 'MÃ BỊ LOẠI BỎ!';
    titleEl.classList.add('error');
  }
  if (labelEl) labelEl.textContent = 'Đường link bị từ chối:';
  if (textEl) {
    textEl.textContent = code;
    textEl.classList.add('error');
  }
  if (statusEl) {
    statusEl.textContent = 'ĐÃ LOẠI BỎ (KHÔNG LƯU)';
    statusEl.className = 'result-status rejected';
  }
  if (countWrapper) {
    countWrapper.innerHTML = `<span style="color: var(--danger-color); font-weight: 600;">${reason || 'Không nhận đường link'}</span>`;
  }

  resultModal.classList.remove('d-none');
}

// --- POPUP THÔNG BÁO TO KHI QUÉT XONG HỢP LỆ (XANH) ---
function showResultModal(code, isNew, count) {
  const resultModal = document.getElementById('scanResultModal');
  const cardEl = document.getElementById('modalResultCard');
  const iconEl = document.getElementById('modalResultIcon');
  const iconSuccess = document.getElementById('modalIconSuccess');
  const iconError = document.getElementById('modalIconError');
  const titleEl = document.getElementById('modalResultTitle');
  const labelEl = document.getElementById('modalResultLabel');
  const textEl = document.getElementById('modalResultText');
  const statusEl = document.getElementById('modalResultStatus');
  const countWrapper = document.getElementById('modalResultCountWrapper');

  if (cardEl) cardEl.classList.remove('is-rejected');
  if (iconEl) iconEl.classList.remove('error');
  if (iconSuccess) iconSuccess.classList.remove('d-none');
  if (iconError) iconError.classList.add('d-none');

  if (titleEl) {
    titleEl.textContent = 'QUÉT THÀNH CÔNG!';
    titleEl.classList.remove('error');
  }
  if (labelEl) labelEl.textContent = 'Nội dung mã:';
  if (textEl) {
    textEl.textContent = code;
    textEl.classList.remove('error');
  }
  if (statusEl) {
    statusEl.textContent = isNew ? 'MÃ MỚI (LẦN ĐẦU)' : 'MÃ TRÙNG (ĐÃ CỘNG DỒN)';
    statusEl.className = `result-status ${isNew ? 'new' : 'repeat'}`;
  }
  if (countWrapper) {
    countWrapper.innerHTML = `Tổng số lượng: <strong id="modalResultQty">${count}</strong>`;
  }

  resultModal.classList.remove('d-none');
}

function closeResultModal() {
  document.getElementById('scanResultModal').classList.add('d-none');
}

// --- RENDER BẢNG DỮ LIỆU ---
function renderTable() {
  const tbody = document.getElementById('qrTableBody');
  const searchInput = document.getElementById('searchInput');
  const emptyState = document.getElementById('emptyState');
  const totalTypesEl = document.getElementById('totalTypes');
  const totalScansEl = document.getElementById('totalScans');

  const filterText = (searchInput ? searchInput.value : '').toLowerCase();

  const allKeys = Object.keys(qrRecords);
  let totalScans = 0;
  allKeys.forEach(k => {
    totalScans += qrRecords[k];
  });

  totalTypesEl.textContent = allKeys.length.toLocaleString();
  totalScansEl.textContent = totalScans.toLocaleString();

  const displayKeys = allKeys.filter(k => k.toLowerCase().includes(filterText));
  currentDisplayKeys = displayKeys;

  if (allKeys.length === 0 || displayKeys.length === 0) {
    emptyState.classList.remove('d-none');
    tbody.innerHTML = '';
    return;
  }

  emptyState.classList.add('d-none');

  let rowsHtml = '';
  displayKeys.forEach((key, index) => {
    const qty = qrRecords[key];
    const escapedKey = escapeHtml(key);

    rowsHtml += `
      <tr>
        <td class="col-index">${index + 1}</td>
        <td class="col-qr"><div class="qr-text-cell">${escapedKey}</div></td>
        <td class="col-qty"><span class="qty-badge">${qty}</span></td>
        <td class="col-action">
          <div class="table-actions">
            <button type="button" class="btn-icon" data-action="edit" data-index="${index}" title="Sửa mã / số lượng">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 20h9"></path>
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
              </svg>
            </button>
            <button type="button" class="btn-icon danger" data-action="delete" data-index="${index}" title="Xóa dòng này">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          </div>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = rowsHtml;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// --- MODAL XÁC NHẬN XÓA TÙY CHỈNH (KHÔNG BỊ CHẶN TRÊN IOS PWA / WEBVIEW) ---
const confirmModal = document.getElementById('confirmModal');
const confirmModalTitle = document.getElementById('confirmModalTitle');
const confirmModalMessage = document.getElementById('confirmModalMessage');
const btnAcceptConfirm = document.getElementById('btnAcceptConfirm');

function openConfirmModal({ title, message, confirmText = 'Xóa', onConfirm }) {
  confirmModalTitle.textContent = title;
  confirmModalMessage.textContent = message;
  btnAcceptConfirm.textContent = confirmText;
  pendingConfirmAction = onConfirm;
  confirmModal.classList.remove('d-none');
  btnAcceptConfirm.focus();
}

function closeConfirmModal() {
  pendingConfirmAction = null;
  confirmModal.classList.add('d-none');
}

// --- THAO TÁC XÓA & SỬA ---
window.deleteRecord = function (key) {
  if (!Object.prototype.hasOwnProperty.call(qrRecords, key)) return;
  openConfirmModal({
    title: 'Xóa mã khỏi danh sách?',
    message: `Bạn có chắc muốn xóa mã sau khỏi danh sách?\n\n"${key}"`,
    confirmText: 'Xóa',
    onConfirm: () => {
      delete qrRecords[key];
      saveData();
      renderTable();
    }
  });
};

function clearAllRecords() {
  const total = Object.keys(qrRecords).length;
  if (total === 0) {
    alert('Danh sách hiện tại đang trống.');
    return;
  }
  openConfirmModal({
    title: 'Xóa toàn bộ danh sách?',
    message: `CẢNH BÁO: Bạn có chắc chắn muốn xóa TOÀN BỘ ${total} loại mã QR đã quét không?\nThao tác này không thể hoàn tác!`,
    confirmText: 'Xóa tất cả',
    onConfirm: () => {
      qrRecords = {};
      saveData();
      renderTable();
      document.getElementById('recentScanCode').textContent = '-';
      document.getElementById('recentScanBadge').textContent = '';
      document.getElementById('recentScanBadge').className = 'recent-badge';
    }
  });
}

// --- MODAL SỬA MÃ & SỐ LƯỢNG THỦ CÔNG ---
const editModal = document.getElementById('editModal');
const editCodeInput = document.getElementById('editCodeInput');
const editQtyInput = document.getElementById('editQtyInput');

window.openEditModal = function (key) {
  if (!Object.prototype.hasOwnProperty.call(qrRecords, key)) return;
  currentEditingKey = key;
  editCodeInput.value = key;
  editQtyInput.value = qrRecords[key] || 1;
  editModal.classList.remove('d-none');
  editQtyInput.focus();
  editQtyInput.select();
};

function closeEditModal() {
  currentEditingKey = null;
  editModal.classList.add('d-none');
}

function saveEditModal() {
  if (currentEditingKey === null) return;

  const newKey = editCodeInput.value.trim();
  if (!newKey) {
    alert('Mã sản phẩm / Tên sản phẩm không được để trống.');
    editCodeInput.focus();
    return;
  }

  const newQty = parseInt(editQtyInput.value, 10);
  if (isNaN(newQty) || newQty < 1) {
    alert('Số lượng phải là số nguyên dương lớn hơn hoặc bằng 1.');
    editQtyInput.focus();
    return;
  }

  if (newKey === currentEditingKey) {
    qrRecords[currentEditingKey] = newQty;
  } else if (Object.prototype.hasOwnProperty.call(qrRecords, newKey)) {
    const existingQty = qrRecords[newKey];
    const shouldMerge = confirm(
      `Mã "${newKey}" đã tồn tại trong danh sách (số lượng hiện tại: ${existingQty}).\n\nBạn có muốn GỘP cộng dồn thành ${existingQty + newQty} không?`
    );
    if (!shouldMerge) return;
    qrRecords[newKey] = existingQty + newQty;
    delete qrRecords[currentEditingKey];
  } else {
    // Giữ nguyên vị trí dòng trong danh sách khi đổi tên mã
    const updatedRecords = {};
    for (const [k, v] of Object.entries(qrRecords)) {
      if (k === currentEditingKey) {
        updatedRecords[newKey] = newQty;
      } else {
        updatedRecords[k] = v;
      }
    }
    qrRecords = updatedRecords;
  }

  saveData();
  renderTable();
  closeEditModal();
}

// --- XUẤT EXCEL (.XLSX) & TỰ ĐỘNG BẬT MENU CHIA SẺ (WEB SHARE API) ---
async function exportToCSV() {
  const keys = Object.keys(qrRecords);
  if (keys.length === 0) {
    alert('Chưa có dữ liệu để xuất file Excel.');
    return;
  }

  const timestamp = new Date().toISOString().slice(0, 10);
  const fileName = `QR_Count_${timestamp}.xlsx`;

  let blob = null;
  let file = null;

  // Sử dụng SheetJS nếu khả dụng để tạo file Excel (.xlsx) chuẩn
  if (typeof XLSX !== 'undefined') {
    const wsData = [
      ['MÃ SẢN PHẨM/ TÊN SẢN PHẨM', 'SỐ LƯỢNG TEM CẦN IN']
    ];

    keys.forEach(key => {
      wsData.push([key, qrRecords[key]]);
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Chuẩn hóa độ rộng cột và chiều cao hàng khớp chính xác 100% với file demo (A: 65, B: 37)
    ws['!cols'] = [
      { wch: 65 }, // Cột A: MÃ SẢN PHẨM/ TÊN SẢN PHẨM
      { wch: 37 }  // Cột B: SỐ LƯỢNG TEM CẦN IN
    ];

    // Chiều cao hàng (hpt): Hàng 1 (Header) cao 22, các hàng dữ liệu cao 15.75
    const rowHeights = [{ hpt: 22 }];
    for (let r = 0; r < keys.length; r++) {
      rowHeights.push({ hpt: 15.75 });
    }
    ws['!rows'] = rowHeights;

    // Tên Sheet chuẩn: "Sheet1" như file demo
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');

    const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    blob = new Blob([wbout], { type: mimeType });
    file = new File([blob], fileName, { type: mimeType });
  } else {
    // Dự phòng (fallback) nếu không có mạng hoặc SheetJS chưa tải xong: xuất CSV UTF-8
    let csvContent = '\uFEFF';
    csvContent += '"MÃ SẢN PHẨM/ TÊN SẢN PHẨM","SỐ LƯỢNG TEM CẦN IN"\r\n';
    keys.forEach(key => {
      const escapedValue = key.replace(/"/g, '""');
      csvContent += `"${escapedValue}",${qrRecords[key]}\r\n`;
    });
    const fallbackName = `QR_Count_${timestamp}.csv`;
    blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    file = new File([blob], fallbackName, { type: 'text/csv;charset=utf-8;' });
  }

  // 1. Tự động kích hoạt menu chia sẻ của điện thoại (Zalo, Drive, Gmail, v.v.)
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title: 'Báo cáo thống kê quét mã QR',
        text: `Danh sách quét mã QR ngày ${timestamp}`,
        files: [file]
      });
      return; // Người dùng đã chia sẻ thành công
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.warn('Không thể mở menu chia sẻ file:', err);
      } else {
        return; // Người dùng chủ động bấm hủy menu chia sẻ
      }
    }
  }

  // 2. Fallback: Nếu mở trên máy tính hoặc trình duyệt không hỗ trợ share file -> Tự động tải về máy
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name || fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// --- NHẬP LẠI DỮ LIỆU TỪ FILE EXCEL (.XLSX / .XLS / .CSV) ---
function parseCSV(text) {
  // Loại bỏ BOM nếu có
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
  }

  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  const result = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // Bỏ qua dòng tiêu đề nếu có
    if (i === 0 && (line.includes('MÃ SẢN PHẨM') || line.includes('SỐ LƯỢNG') || line.includes('DỮ LIỆU') || line.toLowerCase().includes('qr'))) {
      continue;
    }

    // Tách cột bằng dấu phẩy theo chuẩn CSV (hỗ trợ dấu ngoặc kép)
    let parts = [];
    let insideQuotes = false;
    let currentPart = '';

    for (let c = 0; c < line.length; c++) {
      const char = line[c];
      if (char === '"') {
        if (insideQuotes && line[c + 1] === '"') {
          currentPart += '"';
          c++;
        } else {
          insideQuotes = !insideQuotes;
        }
      } else if (char === ',' && !insideQuotes) {
        parts.push(currentPart);
        currentPart = '';
      } else {
        currentPart += char;
      }
    }
    parts.push(currentPart);

    if (parts.length >= 2) {
      const qrData = parts[0].trim();
      const qtyStr = parts[1].trim();
      const qty = parseInt(qtyStr, 10);

      if (qrData && !isNaN(qty) && qty > 0) {
        result[qrData] = (result[qrData] || 0) + qty;
      }
    } else if (parts.length === 1 && parts[0].trim().length > 0) {
      // Trường hợp người dùng nhập file chỉ có danh sách mã (mỗi dòng 1 mã, mặc định số lượng = 1)
      const qrData = parts[0].trim();
      result[qrData] = (result[qrData] || 0) + 1;
    }
  }

  return result;
}

function parseWorkbook(wb) {
  const firstSheetName = wb.SheetNames[0];
  const worksheet = wb.Sheets[firstSheetName];
  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: false });
  const result = {};

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;

    const col0 = row[0] ? String(row[0]).trim() : '';
    const col1 = row[1] !== undefined ? String(row[1]).trim() : '';

    // Bỏ qua tiêu đề
    if (i === 0 && (col0.includes('MÃ SẢN PHẨM') || col0.includes('DỮ LIỆU') || col0.includes('SỐ LƯỢNG') || col0.toLowerCase().includes('qr'))) {
      continue;
    }

    if (col0 && col1) {
      const qty = parseInt(col1, 10);
      if (!isNaN(qty) && qty > 0) {
        result[col0] = (result[col0] || 0) + qty;
      } else {
        result[col0] = (result[col0] || 0) + 1;
      }
    } else if (col0) {
      result[col0] = (result[col0] || 0) + 1;
    }
  }

  return result;
}

function handleImportCSV(event) {
  const file = event.target.files[0];
  if (!file) return;

  const fileName = file.name.toLowerCase();
  const isExcel = fileName.endsWith('.xlsx') || fileName.endsWith('.xls');

  const processData = (data) => {
    const keys = Object.keys(data);
    if (keys.length === 0) {
      throw new Error('Không tìm thấy dữ liệu hợp lệ trong file Excel.');
    }

    const merge = confirm(`Tìm thấy ${keys.length} loại mã trong file Excel.\n\nBạn muốn GỘP vào danh sách hiện tại?\n- Bấm "OK" để GỘP (cộng dồn số lượng).\n- Bấm "Cancel" để GHI ĐÈ thay thế danh sách cũ.`);

    if (merge) {
      for (const [k, v] of Object.entries(data)) {
        qrRecords[k] = (qrRecords[k] || 0) + v;
      }
    } else {
      qrRecords = {};
      for (const [k, v] of Object.entries(data)) {
        qrRecords[k] = v;
      }
    }

    saveData();
    renderTable();
    alert(`Đã nhập thành công ${keys.length} mã từ file Excel!`);
  };

  const reader = new FileReader();

  if (isExcel && typeof XLSX !== 'undefined') {
    reader.onload = function (e) {
      try {
        const data = new Uint8Array(e.target.result);
        const wb = XLSX.read(data, { type: 'array' });
        const parsed = parseWorkbook(wb);
        processData(parsed);
      } catch (err) {
        console.error(err);
        alert('Lỗi khi đọc file Excel (.xlsx): ' + err.message);
      } finally {
        event.target.value = '';
      }
    };
    reader.readAsArrayBuffer(file);
  } else {
    // Xử lý CSV
    reader.onload = function (e) {
      try {
        const text = e.target.result;
        const data = parseCSV(text);
        processData(data);
      } catch (err) {
        console.error(err);
        alert('Lỗi khi đọc file CSV: ' + err.message);
      } finally {
        event.target.value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
  }
}

// --- SAO LƯU & NHẬP JSON ---
function exportToJSON() {
  const keys = Object.keys(qrRecords);
  if (keys.length === 0) {
    alert('Chưa có dữ liệu để xuất JSON.');
    return;
  }

  const jsonStr = JSON.stringify(qrRecords, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const timestamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `QR_Backup_${timestamp}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function handleImportJSON(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function (e) {
    try {
      const data = JSON.parse(e.target.result);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Định dạng JSON không hợp lệ.');
      }

      const merge = confirm('Bạn muốn GỘP dữ liệu mới vào dữ liệu hiện tại?\n\n- Nhấn "OK" để GỘP (cộng dồn số lượng).\n- Nhấn "Cancel" để GHI ĐÈ hoàn toàn danh sách cũ.');

      if (merge) {
        for (const [k, v] of Object.entries(data)) {
          const qty = parseInt(v, 10) || 0;
          if (qty > 0) {
            qrRecords[k] = (qrRecords[k] || 0) + qty;
          }
        }
      } else {
        qrRecords = {};
        for (const [k, v] of Object.entries(data)) {
          const qty = parseInt(v, 10) || 0;
          if (qty > 0) {
            qrRecords[k] = qty;
          }
        }
      }

      saveData();
      renderTable();
      alert('Nhập dữ liệu thành công!');
    } catch (err) {
      console.error(err);
      alert('Lỗi khi đọc file JSON: ' + err.message);
    } finally {
      event.target.value = '';
    }
  };
  reader.readAsText(file);
}

// --- GÁN SỰ KIỆN KHI TRANG TẢI XONG ---
document.addEventListener('DOMContentLoaded', () => {
  // Hiển thị thông tin phiên bản cập nhật
  const versionBadge = document.getElementById('appVersionBadge');
  const versionInfo = document.getElementById('appVersionInfo');
  if (versionBadge) versionBadge.textContent = APP_VERSION;
  if (versionInfo) versionInfo.textContent = `Phiên bản ${APP_VERSION} • Cập nhật: ${APP_UPDATED_AT}`;

  // Tải sẵn engine ZXing-WASM ngay khi mở trang để bấm quét là nhận diện tức thì
  preloadZXingWasm();
  loadData();

  // Bấm icon QR để mở Camera Full Màn Hình & Kích hoạt âm thanh
  document.getElementById('btnOpenScanner').addEventListener('click', () => {
    unlockAudioOnMobile();
    openScannerFullscreen();
  });

  // Kích hoạt âm thanh khi người dùng bấm bất kỳ đâu lần đầu tiên trên màn hình
  document.body.addEventListener('touchstart', unlockAudioOnMobile, { once: true });
  document.body.addEventListener('click', unlockAudioOnMobile, { once: true });

  // Nút X đóng camera (chỉ tạm dừng stream để lần sau mở lại 0ms không hỏi quyền trên iOS)
  document.getElementById('btnCloseScanner').addEventListener('click', () => {
    closeScannerFullscreen(true);
  });

  // Nút đổi camera trước/sau
  document.getElementById('btnSwitchCam').addEventListener('click', switchCamera);

  // Nút trong Popup thông báo kết quả quét:
  // "Quét tiếp mã khác" -> đóng popup và mở lại camera ngay lập tức
  document.getElementById('btnScanNext').addEventListener('click', () => {
    openScannerFullscreen();
  });
  // "Xem bảng thống kê" -> đóng popup
  document.getElementById('btnCloseResult').addEventListener('click', closeResultModal);

  // Tìm kiếm
  const searchInput = document.getElementById('searchInput');
  const btnClearSearch = document.getElementById('btnClearSearch');
  searchInput.addEventListener('input', () => {
    if (searchInput.value.trim().length > 0) {
      btnClearSearch.classList.remove('d-none');
    } else {
      btnClearSearch.classList.add('d-none');
    }
    renderTable();
  });

  btnClearSearch.addEventListener('click', () => {
    searchInput.value = '';
    btnClearSearch.classList.add('d-none');
    renderTable();
  });

  // Xuất & Nhập dữ liệu CSV (Excel)
  document.getElementById('btnExportCSV').addEventListener('click', exportToCSV);
  const fileInputCSV = document.getElementById('fileInputCSV');
  document.getElementById('btnImportCSV').addEventListener('click', () => fileInputCSV.click());
  fileInputCSV.addEventListener('change', handleImportCSV);

  // Xuất & Nhập dữ liệu JSON
  document.getElementById('btnExportJSON').addEventListener('click', exportToJSON);
  const fileInput = document.getElementById('fileInputJSON');
  document.getElementById('btnImportJSON').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', handleImportJSON);

  // Xóa tất cả
  document.getElementById('btnClearAll').addEventListener('click', clearAllRecords);

  // Thao tác Sửa & Xóa trực tiếp trên từng dòng của bảng (Event Delegation)
  document.getElementById('qrTableBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const idx = parseInt(btn.dataset.index, 10);
    if (isNaN(idx) || idx < 0 || idx >= currentDisplayKeys.length) return;
    const key = currentDisplayKeys[idx];

    if (btn.dataset.action === 'edit') {
      openEditModal(key);
    } else if (btn.dataset.action === 'delete') {
      deleteRecord(key);
    }
  });

  // Modal Xác nhận Xóa
  document.getElementById('btnCancelConfirm').addEventListener('click', closeConfirmModal);
  btnAcceptConfirm.addEventListener('click', () => {
    const action = pendingConfirmAction;
    closeConfirmModal();
    if (typeof action === 'function') action();
  });
  confirmModal.addEventListener('click', (e) => {
    if (e.target === confirmModal) closeConfirmModal();
  });

  // Modal Sửa
  document.getElementById('btnCancelEdit').addEventListener('click', closeEditModal);
  document.getElementById('btnSaveEdit').addEventListener('click', saveEditModal);
  editQtyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveEditModal();
    }
  });
  editModal.addEventListener('click', (e) => {
    if (e.target === editModal) closeEditModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!confirmModal.classList.contains('d-none')) closeConfirmModal();
      if (!editModal.classList.contains('d-none')) closeEditModal();
    }
  });

  // Bật / Tắt bảng Debug
  const btnToggleDebug = document.getElementById('btnToggleDebug');
  const btnCloseDebug = document.getElementById('btnCloseDebug');
  const debugPanel = document.getElementById('debugPanel');

  if (btnToggleDebug && debugPanel) {
    btnToggleDebug.addEventListener('click', () => {
      debugPanel.classList.toggle('d-none');
      updateDebugInfo();
    });
  }
  if (btnCloseDebug && debugPanel) {
    btnCloseDebug.addEventListener('click', () => {
      debugPanel.classList.add('d-none');
    });
  }

  // Quản lý vòng đời trang (Page Lifecycle): visibilitychange, pageshow, pagehide
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (isScanning) {
        closeScannerFullscreen(true);
      }
    } else {
      enforceVideoPlayback();
    }
  });

  window.addEventListener('pageshow', () => {
    enforceVideoPlayback();
  });

  window.addEventListener('pagehide', () => {
    if (isScanning) {
      closeScannerFullscreen(false);
    }
  });

  // Đăng ký Service Worker cho Progressive Web App (PWA) & tự động tải lại khi có bản mới
  if ('serviceWorker' in navigator) {
    let swRefreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!swRefreshing) {
        swRefreshing = true;
        window.location.reload();
      }
    });
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      reg.update().catch(() => {});
    }).catch(err => {
      console.warn('SW registration failed:', err);
    });
  }
});
