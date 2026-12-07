async function finishLogin() {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  const code = params.get('code');
  const state = params.get('state');
  const status = document.getElementById('status');
  if (params.get('error') === 'access_denied') {
    status.textContent = 'Bạn đã từ chối quyền truy cập Iris-SVM.';
    return;
  }
  if (!code || !state) {
    status.textContent = 'Yêu cầu đăng nhập đã hết hạn. Hãy quay lại Iris-SVM để thử lại.';
    return;
  }
  try {
    const response = await fetch('/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, state }),
      signal: AbortSignal.timeout(35000),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      status.textContent = error.error || 'Không thể xác minh đăng nhập.';
      return;
    }
    sessionStorage.setItem('iris_login_completed', '1');
    location.replace('/');
  } catch {
    status.textContent = 'Không thể kết nối dịch vụ đăng nhập. Hãy quay lại Iris-SVM để thử lại.';
  }
}

void finishLogin();
