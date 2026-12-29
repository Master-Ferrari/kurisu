package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	officialHubPublicKeySPKI = "MCowBQYDK2VwAyEAWm8HgT+HqfSCMC9y7erIcVupYtljtppI37zRsf4ay4w="
	maxInstallerMetaBytes    = 2 * 1024 * 1024
)

type SelfUpdateProgress struct {
	Stage      string `json:"stage"`
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Percent    int    `json:"percent"`
	Message    string `json:"message"`
}

type hubArtifactSpec struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type hubReleaseManifest struct {
	Schema   int                        `json:"schema"`
	Sequence int64                      `json:"sequence"`
	Desktop  string                     `json:"desktop"`
	Native   map[string]hubArtifactSpec `json:"native"`
}

type installerMetadataResponse struct {
	Ok              bool             `json:"ok"`
	Mode            string           `json:"mode"`
	ManifestRaw     string           `json:"manifestRaw"`
	Signature       string           `json:"signature"`
	OfficialKeyUsed *bool            `json:"officialKeyUsed"`
	DesktopVersion  string           `json:"desktopVersion"`
	ArtifactName    string           `json:"artifactName"`
	Artifact        *hubArtifactSpec `json:"artifact"`
	Error           string           `json:"error"`
	LegacyNoMeta    bool             `json:"-"`
}

var (
	errInstallerUnauthorized    = errors.New("installer unauthorized")
	errInstallerRedirectBlocked = errors.New("перенаправление на внешний адрес или небезопасный протокол при обновлении запрещено")
)

func expectedInstallerArtifactName(plat string) (string, error) {
	switch plat {
	case "windows":
		return "KurisuConnect.exe", nil
	case "darwin-arm64":
		return "Amadeus-macOS-arm64.dmg", nil
	case "darwin-x64":
		return "Amadeus-macOS-x86_64.dmg", nil
	default:
		return "", fmt.Errorf("неизвестная платформа обновления: %s", plat)
	}
}

func macDmgAttachArgs(mountDir, dmgPath string) []string {
	return []string{
		"attach",
		"-nobrowse",
		"-readonly",
		"-plist",
		"-mountpoint",
		mountDir,
		dmgPath,
	}
}

func parseHubPublicKeySPKI(spkiBase64 string) (ed25519.PublicKey, error) {
	der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(spkiBase64))
	if err != nil {
		return nil, errors.New("некорректный публичный ключ hub")
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, errors.New("некорректный публичный ключ hub")
	}
	pub, ok := parsed.(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil, errors.New("публичный ключ hub должен иметь тип ed25519")
	}
	return pub, nil
}

func isValidSHA256Hex(raw string) bool {
	if len(raw) != 64 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

type parsedSemver struct {
	nums [3]int
	pre  string
}

func parseStrictSemver(raw string) (parsedSemver, bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if s == "" {
		return parsedSemver{}, false
	}
	if plusIdx := strings.IndexByte(s, '+'); plusIdx >= 0 {
		if plusIdx == len(s)-1 {
			return parsedSemver{}, false
		}
		s = s[:plusIdx]
	}
	var pre string
	if dashIdx := strings.IndexByte(s, '-'); dashIdx >= 0 {
		pre = s[dashIdx+1:]
		if pre == "" {
			return parsedSemver{}, false
		}
		s = s[:dashIdx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return parsedSemver{}, false
	}
	var out parsedSemver
	out.pre = pre
	for i := 0; i < 3; i++ {
		p := parts[i]
		if p == "" || (len(p) > 1 && p[0] == '0') {
			return parsedSemver{}, false
		}
		for j := 0; j < len(p); j++ {
			if p[j] < '0' || p[j] > '9' {
				return parsedSemver{}, false
			}
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return parsedSemver{}, false
		}
		out.nums[i] = n
	}
	return out, true
}

func comparePrerelease(a, b string) int {
	if a == b {
		return 0
	}
	if a == "" {
		return 1
	}
	if b == "" {
		return -1
	}
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		if i >= len(pa) {
			return -1
		}
		if i >= len(pb) {
			return 1
		}
		na, errA := strconv.Atoi(pa[i])
		nb, errB := strconv.Atoi(pb[i])
		switch {
		case errA == nil && errB == nil:
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
		case errA == nil && errB != nil:
			return -1
		case errA != nil && errB == nil:
			return 1
		default:
			if pa[i] != pb[i] {
				if pa[i] < pb[i] {
					return -1
				}
				return 1
			}
		}
	}
	return 0
}

func compareSemver(a, b string) (int, error) {
	va, okA := parseStrictSemver(a)
	vb, okB := parseStrictSemver(b)
	if !okA || !okB {
		return 0, errors.New("некорректная версия клиента в манифесте обновления")
	}
	for i := 0; i < 3; i++ {
		if va.nums[i] != vb.nums[i] {
			if va.nums[i] < vb.nums[i] {
				return -1, nil
			}
			return 1, nil
		}
	}
	return comparePrerelease(va.pre, vb.pre), nil
}

func installerEffectivePort(scheme, port string) string {
	if port != "" {
		return port
	}
	switch strings.ToLower(scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

func sameSchemeAndHost(a, b *url.URL) bool {
	if a == nil || b == nil || a.User != nil || b.User != nil {
		return false
	}
	sa := strings.ToLower(a.Scheme)
	sb := strings.ToLower(b.Scheme)
	if (sa != "https" && sa != "http") || sa != sb {
		return false
	}
	ha := strings.ToLower(a.Hostname())
	hb := strings.ToLower(b.Hostname())
	if ha == "" || ha != hb {
		return false
	}
	return installerEffectivePort(sa, a.Port()) == installerEffectivePort(sb, b.Port())
}

func sameOriginInstallerClient(base *http.Client, originOrTargetURL string) (*http.Client, error) {
	parsedOrigin, err := url.Parse(strings.TrimSpace(originOrTargetURL))
	if err != nil || parsedOrigin.User != nil {
		return nil, errors.New("некорректный адрес обновления")
	}
	scheme := strings.ToLower(parsedOrigin.Scheme)
	if (scheme != "https" && scheme != "http") || parsedOrigin.Hostname() == "" {
		return nil, errors.New("некорректный адрес обновления")
	}
	var cloned http.Client
	if base != nil {
		cloned = *base
	}
	cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errors.New("слишком много перенаправлений при загрузке обновления")
		}
		if !sameSchemeAndHost(req.URL, parsedOrigin) {
			return errInstallerRedirectBlocked
		}
		return nil
	}
	return &cloned, nil
}

func verifyHubManifestSignature(manifestRaw, signatureB64 string, pubKey ed25519.PublicKey) error {
	if manifestRaw == "" || strings.TrimSpace(signatureB64) == "" {
		return errors.New("отсутствует криптографическая подпись манифеста hub")
	}
	if len(pubKey) != ed25519.PublicKeySize {
		return errors.New("некорректный публичный ключ hub")
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(signatureB64))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return errors.New("некорректный формат подписи обновления hub")
	}
	if !ed25519.Verify(pubKey, []byte(manifestRaw), sigBytes) {
		return errors.New("недействительная криптографическая подпись обновления hub")
	}
	return nil
}

func parseAndValidateHubManifest(manifestRaw, expectedArtifact, currentVersion string) (*hubArtifactSpec, error) {
	if strings.TrimSpace(manifestRaw) == "" {
		return nil, errors.New("пустой манифест обновления hub")
	}
	var manifest hubReleaseManifest
	if err := json.Unmarshal([]byte(manifestRaw), &manifest); err != nil {
		return nil, errors.New("не удалось разобрать манифест обновления hub")
	}
	if manifest.Schema != 1 {
		return nil, errors.New("неподдерживаемая схема манифеста обновления hub")
	}
	cmp, err := compareSemver(manifest.Desktop, currentVersion)
	if err != nil {
		return nil, err
	}
	if cmp <= 0 {
		return nil, errors.New("обновление отклонено: версия на сервере не новее установленной")
	}
	spec, ok := manifest.Native[expectedArtifact]
	if !ok {
		return nil, errors.New("в манифесте hub отсутствует пакет для текущей платформы")
	}
	spec.SHA256 = strings.ToLower(strings.TrimSpace(spec.SHA256))
	if !isValidSHA256Hex(spec.SHA256) || spec.Size <= 0 {
		return nil, errors.New("некорректные метаданные файла в манифесте hub")
	}
	return &spec, nil
}

func verifyInstallerMetadataPolicy(
	origin, plat, currentVersion string,
	meta *installerMetadataResponse,
	officialPubKey ed25519.PublicKey,
) (*hubArtifactSpec, error) {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.User != nil || u.Hostname() == "" {
		return nil, errors.New("некорректный адрес сервера обновления")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return nil, errors.New("некорректный протокол сервера обновления")
	}
	expectedArtifact, err := expectedInstallerArtifactName(plat)
	if err != nil {
		return nil, err
	}

	if scheme == "http" {
		if meta == nil || meta.LegacyNoMeta || meta.Mode != "hub" {
			return nil, errors.New("обновление по незашифрованному http:// запрещено без подписанного релиза hub")
		}
		if meta.OfficialKeyUsed != nil && !*meta.OfficialKeyUsed {
			return nil, errors.New("обновление по незашифрованному http:// требует официальную подпись hub")
		}
		if err := verifyHubManifestSignature(meta.ManifestRaw, meta.Signature, officialPubKey); err != nil {
			return nil, err
		}
		spec, err := parseAndValidateHubManifest(meta.ManifestRaw, expectedArtifact, currentVersion)
		if err != nil {
			return nil, err
		}
		if err := checkMetaConsistency(meta, expectedArtifact, spec); err != nil {
			return nil, err
		}
		return spec, nil
	}

	// HTTPS origin
	if meta == nil || meta.LegacyNoMeta {
		return nil, nil
	}
	switch meta.Mode {
	case "hub":
		if meta.OfficialKeyUsed == nil || *meta.OfficialKeyUsed {
			if err := verifyHubManifestSignature(meta.ManifestRaw, meta.Signature, officialPubKey); err != nil {
				return nil, err
			}
		}
		spec, err := parseAndValidateHubManifest(meta.ManifestRaw, expectedArtifact, currentVersion)
		if err != nil {
			return nil, err
		}
		if err := checkMetaConsistency(meta, expectedArtifact, spec); err != nil {
			return nil, err
		}
		return spec, nil
	case "dist":
		return nil, nil
	default:
		return nil, errors.New("неизвестный режим обновления на сервере")
	}
}

func checkMetaConsistency(meta *installerMetadataResponse, expectedArtifact string, spec *hubArtifactSpec) error {
	if name := strings.TrimSpace(meta.ArtifactName); name != "" && name != expectedArtifact {
		return errors.New("имя файла обновления не соответствует текущей платформе")
	}
	if meta.Artifact != nil {
		if meta.Artifact.Size != spec.Size || !strings.EqualFold(strings.TrimSpace(meta.Artifact.SHA256), spec.SHA256) {
			return errors.New("метаданные файла обновления не совпадают с подписанным манифестом")
		}
	}
	return nil
}

func fetchInstallerMetadata(ctx context.Context, client *http.Client, origin, plat string) (*installerMetadataResponse, error) {
	safeClient, err := sameOriginInstallerClient(client, origin)
	if err != nil {
		return nil, err
	}
	metaURL := strings.TrimRight(strings.TrimSpace(origin), "/") +
		"/app/api/desktop-installer?platform=" + url.QueryEscape(plat) + "&meta=1"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, metaURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Amadeus/2.0")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Cache-Control", "no-cache")

	res, err := safeClient.Do(req)
	if err != nil {
		if errors.Is(err, errInstallerRedirectBlocked) {
			return nil, errInstallerRedirectBlocked
		}
		return nil, errors.New("не удалось проверить обновление: проверь соединение")
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized {
		return nil, errInstallerUnauthorized
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("сервер вернул ошибку %d при проверке обновления", res.StatusCode)
	}

	ct := strings.ToLower(res.Header.Get("Content-Type"))
	if !strings.Contains(ct, "application/json") {
		// Old Core (<= 35) ignores meta=1 and streams the binary installer; close immediately without reading.
		return &installerMetadataResponse{LegacyNoMeta: true}, nil
	}

	raw, err := io.ReadAll(io.LimitReader(res.Body, maxInstallerMetaBytes+1))
	if err != nil || len(raw) > maxInstallerMetaBytes {
		return nil, errors.New("некорректный ответ метаданных обновления")
	}
	var meta installerMetadataResponse
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, errors.New("некорректный формат метаданных обновления")
	}
	if !meta.Ok {
		if msg := strings.TrimSpace(meta.Error); msg != "" {
			return nil, errors.New(strings.ToLower(msg))
		}
		return nil, errors.New("сервер отклонил проверку метаданных обновления")
	}
	return &meta, nil
}

func verifyDownloadedArtifact(filePath string, spec *hubArtifactSpec) error {
	if spec == nil {
		return nil
	}
	f, err := os.Open(filePath)
	if err != nil {
		return errors.New("не удалось открыть скачанный файл обновления для проверки")
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return errors.New("не удалось проверить размер файла обновления")
	}
	if st.Size() != spec.Size {
		return fmt.Errorf("размер файла обновления (%d байт) не совпадает с манифестом (%d байт)", st.Size(), spec.Size)
	}

	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		return errors.New("ошибка при проверке контрольной суммы обновления")
	}
	gotHex := hex.EncodeToString(hasher.Sum(nil))
	if gotHex != strings.ToLower(strings.TrimSpace(spec.SHA256)) {
		return errors.New("контрольная сумма sha-256 файла обновления не совпадает с манифестом")
	}
	return nil
}

func downloadAndVerifyInstaller(
	ctx context.Context,
	client *http.Client,
	origin, plat, currentVersion, destPath string,
	minBytes int64,
	trustedPubKeySPKI string,
	onProgress func(downloaded, total int64),
	onVerifying func(),
) error {
	pubKey, err := parseHubPublicKeySPKI(trustedPubKeySPKI)
	if err != nil {
		return err
	}
	meta, err := fetchInstallerMetadata(ctx, client, origin, plat)
	if err != nil {
		return err
	}
	expectedSpec, err := verifyInstallerMetadataPolicy(origin, plat, currentVersion, meta, pubKey)
	if err != nil {
		return err
	}

	installerURL := strings.TrimRight(strings.TrimSpace(origin), "/") +
		"/app/api/desktop-installer?platform=" + url.QueryEscape(plat)
	var maxBytes int64
	if expectedSpec != nil {
		maxBytes = expectedSpec.Size
	}
	if _, err := downloadInstallerToFileWithLimit(ctx, client, installerURL, destPath, minBytes, maxBytes, onProgress); err != nil {
		_ = os.Remove(destPath)
		return err
	}

	if expectedSpec != nil {
		if onVerifying != nil {
			onVerifying()
		}
		if err := verifyDownloadedArtifact(destPath, expectedSpec); err != nil {
			_ = os.Remove(destPath)
			return err
		}
	}
	return nil
}

func installerPlatformForRuntime(goos, goarch string) (string, error) {
	switch goos {
	case "windows":
		return "windows", nil
	case "darwin":
		switch goarch {
		case "arm64":
			return "darwin-arm64", nil
		case "amd64":
			return "darwin-x64", nil
		default:
			return "", fmt.Errorf("неподдерживаемая архитектура macos: %s", goarch)
		}
	default:
		return "", errors.New("автообновление недоступно для этой платформы")
	}
}

func (a *App) CanSelfUpdate() bool {
	_, err := installerPlatformForRuntime(goruntime.GOOS, goruntime.GOARCH)
	return err == nil
}

func (a *App) emitUpdateProgress(stage, message string, downloaded, total int64) {
	if a.ctx == nil {
		return
	}
	pct := 0
	if total > 0 {
		pct = int((downloaded * 100) / total)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
	} else if stage == "verifying" || stage == "installing" || stage == "restarting" {
		pct = 100
	}
	runtime.EventsEmit(a.ctx, "amadeus:self-update", SelfUpdateProgress{
		Stage:      stage,
		Downloaded: downloaded,
		Total:      total,
		Percent:    pct,
		Message:    message,
	})
}

func (a *App) SelfUpdate() error {
	a.updateMu.Lock()
	if a.updating {
		a.updateMu.Unlock()
		return errors.New("обновление уже выполняется")
	}
	a.updating = true
	a.updateMu.Unlock()

	fail := func(err error) error {
		a.updateMu.Lock()
		a.updating = false
		a.updateMu.Unlock()
		a.emitUpdateProgress("error", err.Error(), 0, 0)
		return err
	}

	plat, err := installerPlatformForRuntime(goruntime.GOOS, goruntime.GOARCH)
	if err != nil {
		return fail(err)
	}

	baseCtx := a.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(baseCtx, 10*time.Minute)
	defer cancel()

	a.emitUpdateProgress("downloading", "подготовка загрузки…", 0, 0)
	if err := a.performPlatformSelfUpdate(ctx, plat); err != nil {
		return fail(err)
	}

	a.emitUpdateProgress("restarting", "перезапуск Amadeus…", 0, 0)
	a.quitForUpdate()
	return nil
}

func (a *App) quitForUpdate() {
	go func() {
		time.Sleep(150 * time.Millisecond)
		if a.ctx != nil {
			runtime.Quit(a.ctx)
		}
		time.Sleep(2 * time.Second)
		os.Exit(0)
	}()
}

func (a *App) downloadInstaller(ctx context.Context, plat, destPath string, minBytes int64) error {
	origin := getCoreOrigin()
	onProgress := func(downloaded, total int64) {
		a.emitUpdateProgress("downloading", "скачивание обновления…", downloaded, total)
	}
	onVerifying := func() {
		a.emitUpdateProgress("verifying", "проверка подписи и контрольной суммы…", 0, 0)
	}
	err := downloadAndVerifyInstaller(
		ctx, a.httpClient, origin, plat, appVersion, destPath, minBytes,
		officialHubPublicKeySPKI, onProgress, onVerifying,
	)
	if errors.Is(err, errInstallerUnauthorized) {
		if authErr := a.EnsureAuth(); authErr == nil {
			err = downloadAndVerifyInstaller(
				ctx, a.httpClient, origin, plat, appVersion, destPath, minBytes,
				officialHubPublicKeySPKI, onProgress, onVerifying,
			)
		}
	}
	return err
}

func downloadInstallerToFile(
	ctx context.Context,
	client *http.Client,
	rawURL, destPath string,
	minBytes int64,
	onProgress func(downloaded, total int64),
) (int64, error) {
	return downloadInstallerToFileWithLimit(ctx, client, rawURL, destPath, minBytes, 0, onProgress)
}

func downloadInstallerToFileWithLimit(
	ctx context.Context,
	client *http.Client,
	rawURL, destPath string,
	minBytes, maxBytes int64,
	onProgress func(downloaded, total int64),
) (int64, error) {
	safeClient, err := sameOriginInstallerClient(client, rawURL)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", "Amadeus/2.0")
	req.Header.Set("Cache-Control", "no-cache")

	res, err := safeClient.Do(req)
	if err != nil {
		if errors.Is(err, errInstallerRedirectBlocked) {
			return 0, errInstallerRedirectBlocked
		}
		return 0, errors.New("не удалось скачать обновление: проверь соединение")
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized {
		return 0, errInstallerUnauthorized
	}
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("сервер вернул ошибку %d при загрузке обновления", res.StatusCode)
	}

	total := res.ContentLength
	if total > 0 && minBytes > 0 && total < minBytes {
		return 0, errors.New("сервер вернул повреждённый файл обновления")
	}
	if total > 0 && maxBytes > 0 && total != maxBytes {
		return 0, errors.New("размер файла обновления на сервере не совпадает с манифестом")
	}

	f, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return 0, err
	}

	closed := false
	defer func() {
		if !closed {
			_ = f.Close()
		}
	}()

	if onProgress != nil {
		onProgress(0, total)
	}

	buf := make([]byte, 32*1024)
	var written int64
	var lastEmit time.Time
	for {
		n, rerr := res.Body.Read(buf)
		if n > 0 {
			if maxBytes > 0 && written+int64(n) > maxBytes {
				return written, errors.New("размер скачиваемого обновления превышает указанный в манифесте")
			}
			wn, werr := f.Write(buf[:n])
			written += int64(wn)
			if werr != nil {
				return written, errors.New("ошибка записи файла обновления на диск")
			}
			if onProgress != nil && time.Since(lastEmit) >= 80*time.Millisecond {
				lastEmit = time.Now()
				onProgress(written, total)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return written, errors.New("загрузка обновления прервалась")
		}
	}

	if total > 0 && written != total {
		return written, errors.New("файл обновления скачался не полностью")
	}
	if maxBytes > 0 && written != maxBytes {
		return written, errors.New("размер скачанного файла обновления не совпадает с манифестом")
	}
	if minBytes > 0 && written < minBytes {
		return written, errors.New("файл обновления слишком мал или повреждён")
	}
	if err := f.Sync(); err != nil {
		return written, err
	}
	closed = true
	if err := f.Close(); err != nil {
		return written, err
	}
	if onProgress != nil {
		onProgress(written, total)
	}
	return written, nil
}

func validatePEHeader(filePath string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	var magic [2]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return errors.New("не удалось прочитать заголовок обновления")
	}
	if magic[0] != 'M' || magic[1] != 'Z' {
		return errors.New("скачанный файл не является исполняемым файлом windows")
	}
	return nil
}

func buildInviteTrailer(invite string) []byte {
	trimmed := strings.TrimSpace(invite)
	if validateInvite(trimmed) != nil {
		return nil
	}
	buf := make([]byte, 128)
	copy(buf, []byte(inviteTrailerHeader+trimmed+"\n"))
	return buf
}

func appendInviteTrailerIfMissing(exePath, invite string) error {
	trailer := buildInviteTrailer(invite)
	if len(trailer) == 0 {
		return nil
	}
	if existing := extractInviteFromTrailer(exePath); existing != "" {
		return nil
	}
	f, err := os.OpenFile(exePath, os.O_WRONLY|os.O_APPEND, 0755)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(trailer); err != nil {
		return err
	}
	return f.Sync()
}

func findMacAppBundle(exePath string) string {
	slashed := filepath.ToSlash(strings.TrimSpace(exePath))
	if slashed == "" {
		return ""
	}
	parts := strings.Split(slashed, "/")
	for i, p := range parts {
		if strings.HasSuffix(strings.ToLower(p), ".app") && len(p) > 4 {
			bundle := strings.Join(parts[:i+1], "/")
			if strings.HasPrefix(slashed, "/") && !strings.HasPrefix(bundle, "/") {
				bundle = "/" + bundle
			}
			return bundle
		}
	}
	return ""
}

func resolveMacInstallTarget(appBundle string) string {
	slashed := strings.TrimRight(filepath.ToSlash(strings.TrimSpace(appBundle)), "/")
	if slashed == "" {
		return ""
	}
	if strings.HasPrefix(slashed, "/Volumes/") || strings.Contains(slashed, "/AppTranslocation/") {
		base := path.Base(slashed)
		if base == "" || base == "." || base == "/" {
			base = "Amadeus.app"
		}
		return "/Applications/" + base
	}
	return slashed
}

func isDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".amadeus-writecheck-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

func copyFileAtomicStage(srcPath, stagePath string, mode os.FileMode) error {
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()

	_ = os.Remove(stagePath)
	out, err := os.OpenFile(stagePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(stagePath)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(stagePath)
		return err
	}
	return out.Close()
}

func replaceFileWithRetry(srcPath, targetPath string, attempts int, delay time.Duration) error {
	if attempts < 1 {
		attempts = 1
	}
	stagePath := targetPath + ".stage"
	backupPath := targetPath + ".old"
	if err := copyFileAtomicStage(srcPath, stagePath, 0755); err != nil {
		return err
	}

	var lastErr error
	for i := 0; i < attempts; i++ {
		_ = os.Remove(backupPath)
		hadTarget := false
		if _, statErr := os.Stat(targetPath); statErr == nil {
			if err := os.Rename(targetPath, backupPath); err != nil {
				lastErr = err
				time.Sleep(delay)
				continue
			}
			hadTarget = true
		}
		if err := os.Rename(stagePath, targetPath); err != nil {
			if hadTarget {
				_ = os.Rename(backupPath, targetPath)
			}
			lastErr = err
			time.Sleep(delay)
			continue
		}
		if hadTarget {
			_ = os.Remove(backupPath)
		}
		return nil
	}
	_ = os.Remove(stagePath)
	if lastErr != nil {
		return lastErr
	}
	return errors.New("не удалось заменить исполняемый файл")
}

func resolveCurrentExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, lerr := filepath.EvalSymlinks(exe); lerr == nil && resolved != "" {
		return resolved, nil
	}
	return filepath.Clean(exe), nil
}
