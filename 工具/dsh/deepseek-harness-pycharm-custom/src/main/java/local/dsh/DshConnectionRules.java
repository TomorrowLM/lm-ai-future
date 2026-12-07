package local.dsh;

import java.net.URI;
import java.util.regex.Pattern;

final class DshConnectionRules {
  static final String SHARED_URL = "http://127.0.0.1:3080";
  private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9._-]{16,}");

  private DshConnectionRules() {}

  static boolean isSharedOrigin(String value) {
    try {
      URI uri = URI.create(value);
      return "http".equalsIgnoreCase(uri.getScheme())
        && "127.0.0.1".equalsIgnoreCase(uri.getHost())
        && uri.getPort() == 3080
        && uri.getUserInfo() == null;
    } catch (RuntimeException ex) {
      return false;
    }
  }

  static boolean isAuthenticationUrl(String value) {
    try {
      String input = value == null ? "" : value.trim();
      if (!isSharedOrigin(input)) return false;
      URI uri = URI.create(input);
      if (uri.getFragment() != null || (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath()))) return false;
      String query = uri.getRawQuery();
      if (query == null) return false;

      int tokenCount = 0;
      for (String part : query.split("&")) {
        int equals = part.indexOf('=');
        if (equals < 0 || !"token".equals(part.substring(0, equals))) continue;
        tokenCount++;
        if (!TOKEN.matcher(part.substring(equals + 1)).matches()) return false;
      }
      return tokenCount == 1;
    } catch (RuntimeException ex) {
      return false;
    }
  }
}
