package local.dsh;

import com.google.gson.Gson;
import com.google.gson.reflect.TypeToken;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;

/** Starts or discovers the per-user DSH manager and asks it for an in-memory auth URL. */
final class DshSharedManagerClient {
  private static final String MANAGER_URL = "http://127.0.0.1:3081";
  private static final Gson GSON = new Gson();
  private static final long START_WAIT_MS = 20_000;

  private DshSharedManagerClient() {}

  static String openSession(String projectPath) throws IOException {
    return session(projectPath, false);
  }

  static String restartSession(String projectPath) throws IOException {
    return session(projectPath, true);
  }

  private static String session(String projectPath, boolean restart) throws IOException {
    Path home = managerHome();
    if (!isManagerReady()) startManager(home);
    if (!isManagerReady()) throw new IOException("共享 DSH 管理器未能启动");

    Path keyFile = home.resolve("manager.key");
    String key = Files.readString(keyFile, StandardCharsets.UTF_8).trim();
    if (!key.matches("[a-f0-9]{64}")) throw new IOException("共享管理器密钥文件无效");

    Map<String, Object> request = new HashMap<>();
    request.put("command", "dsh.cmd");
    request.put("prefix", new String[0]);
    if (projectPath != null && !projectPath.isBlank()) request.put("cwd", projectPath);
    String response = send(restart ? "/v1/restart" : "/v1/session", "POST", key, GSON.toJson(request));
    Map<String, Object> payload = GSON.fromJson(response, new TypeToken<Map<String, Object>>() {}.getType());
    Object value = payload == null ? null : payload.get("url");
    if (!(value instanceof String authUrl)
        || !(DshConnectionRules.isAuthenticationUrl(authUrl) || DshConnectionRules.isSharedOrigin(authUrl))) {
      throw new IOException("共享管理器没有返回有效的本机 DSH 会话地址");
    }
    return authUrl;
  }

  private static Path managerHome() {
    String localAppData = System.getenv("LOCALAPPDATA");
    Path root = localAppData == null || localAppData.isBlank()
      ? Path.of(System.getProperty("user.home"), "AppData", "Local")
      : Path.of(localAppData);
    return root.resolve("DeepSeekHarness").resolve("shared-manager");
  }

  private static boolean isManagerReady() {
    HttpURLConnection connection = null;
    try {
      connection = (HttpURLConnection) new URL(MANAGER_URL + "/health").openConnection();
      connection.setConnectTimeout(500);
      connection.setReadTimeout(500);
      return connection.getResponseCode() == 200;
    } catch (Exception ignored) {
      return false;
    } finally {
      if (connection != null) connection.disconnect();
    }
  }

  private static void startManager(Path home) throws IOException {
    Files.createDirectories(home);
    byte[] script;
    try (InputStream input = DshSharedManagerClient.class.getResourceAsStream("/shared-manager.js")) {
      if (input == null) throw new IOException("插件缺少共享管理器资源");
      script = input.readAllBytes();
    }
    String hash;
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(script);
      StringBuilder hex = new StringBuilder();
      for (byte value : digest) hex.append(String.format("%02x", value));
      hash = hex.substring(0, 16);
    } catch (Exception error) {
      throw new IOException("无法校验共享管理器资源", error);
    }
    Path scriptPath = home.resolve("shared-manager-" + hash + ".js");
    if (!Files.exists(scriptPath)) Files.write(scriptPath, script);

    ProcessBuilder processBuilder = new ProcessBuilder(findNode(), scriptPath.toString());
    processBuilder.directory(home.toFile());
    processBuilder.redirectInput(ProcessBuilder.Redirect.from(new java.io.File("NUL")));
    processBuilder.redirectOutput(ProcessBuilder.Redirect.DISCARD);
    processBuilder.redirectError(ProcessBuilder.Redirect.DISCARD);
    processBuilder.start();

    long deadline = System.currentTimeMillis() + START_WAIT_MS;
    while (System.currentTimeMillis() < deadline) {
      if (isManagerReady()) return;
      try { Thread.sleep(250); }
      catch (InterruptedException error) {
        Thread.currentThread().interrupt();
        throw new IOException("等待共享管理器时被中断", error);
      }
    }
  }

  private static String findNode() throws IOException {
    String pathValue = System.getenv("PATH");
    if (pathValue != null) {
      for (String directory : pathValue.split(java.util.regex.Pattern.quote(java.io.File.pathSeparator))) {
        if (directory.isBlank()) continue;
        Path candidate = Path.of(directory).resolve("node.exe");
        if (Files.isRegularFile(candidate)) return candidate.toString();
        candidate = Path.of(directory).resolve("node");
        if (Files.isRegularFile(candidate)) return candidate.toString();
      }
    }
    return "node.exe"; // Let Windows PATH resolution provide the concrete error if missing.
  }

  private static String send(String route, String method, String key, String body) throws IOException {
    HttpURLConnection connection = null;
    try {
      connection = (HttpURLConnection) new URL(MANAGER_URL + route).openConnection();
      connection.setRequestMethod(method);
      connection.setConnectTimeout(3_000);
      connection.setReadTimeout(75_000);
      connection.setRequestProperty("Authorization", "Bearer " + key);
      connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
      connection.setDoOutput(true);
      connection.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8));
      int status = connection.getResponseCode();
      InputStream stream = status >= 200 && status < 300 ? connection.getInputStream() : connection.getErrorStream();
      String result = stream == null ? "" : new String(stream.readAllBytes(), StandardCharsets.UTF_8);
      if (status < 200 || status >= 300) {
        Map<String, Object> payload = GSON.fromJson(result, new TypeToken<Map<String, Object>>() {}.getType());
        Object message = payload == null ? null : payload.get("error");
        throw new IOException(message instanceof String ? (String) message : "共享管理器请求失败（HTTP " + status + "）");
      }
      return result;
    } finally {
      if (connection != null) connection.disconnect();
    }
  }
}
