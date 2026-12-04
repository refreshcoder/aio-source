package com.github.catvod.spider;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import com.github.catvod.crawler.Spider;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Local config/token center.
 *
 * The jar owns a loopback-only HTTP server and app-private token storage, so
 * cloud-drive sites can all read http://127.0.0.1:15978/token.json without any
 * credential ever reaching the aggregation service.
 */
public class Hub extends Spider {
  private static final int PORT = 15978;
  private static final String PREFS = "tvbox_hub";
  private static final String KEY = "cloud_token";
  private static final AtomicBoolean STARTED = new AtomicBoolean(false);
  private static final AtomicBoolean STARTING = new AtomicBoolean(false);
  private static volatile ServerSocket server;
  private static volatile String startError = null;
  private static volatile SharedPreferences prefs;

  @Override
  public void init(Context context, String extend) {
    if (context != null) {
      prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
    startServer();
    Thread check = new Thread(new Runnable() {
      @Override
      public void run() {
        try {
          Thread.sleep(500);
          selfTest();
        } catch (Throwable ignored) {
        }
      }
    }, "tvbox-hub-selftest");
    check.setDaemon(true);
    check.start();
  }

  @Override
  public String homeContent(boolean filter) {
    return "{\"class\":[{\"type_id\":\"1\",\"type_name\":\"网盘配置\"},{\"type_id\":\"2\",\"type_name\":\"使用说明\"}],\"list\":[{\"vod_id\":\"open-config\",\"vod_name\":\"打开网盘配置\",\"vod_pic\":\"\",\"vod_remarks\":\"管理本机统一 Token\"},{\"vod_id\":\"help\",\"vod_name\":\"使用说明\",\"vod_pic\":\"\",\"vod_remarks\":\"Token 只在本机\"}]}";
  }

  @Override
  public String categoryContent(String tid, String pg, boolean filter, java.util.HashMap<String, String> extend) {
    if ("2".equals(tid)) {
      return "{\"page\":1,\"pagecount\":1,\"limit\":20,\"total\":1,\"list\":[{\"vod_id\":\"help\",\"vod_name\":\"使用说明\",\"vod_pic\":\"\",\"vod_remarks\":\"Token 只在本机\"}]}";
    }
    return "{\"page\":1,\"pagecount\":1,\"limit\":20,\"total\":1,\"list\":[{\"vod_id\":\"open-config\",\"vod_name\":\"打开网盘配置\",\"vod_pic\":\"\",\"vod_remarks\":\"管理本机统一 Token\"}]}";
  }

  @Override
  public String detailContent(List<String> ids) {
    String id = ids != null && ids.size() > 0 ? ids.get(0) : "";
    if ("help".equals(id)) {
      return "{\"list\":[{\"vod_id\":\"help\",\"vod_name\":\"使用说明\",\"vod_pic\":\"\",\"vod_content\":\"1. 打开「网盘配置」标签页，点击「打开网盘配置」。\\n2. 在打开的本地页面里填写夸克/UC/115/阿里等 Cookie 或 token。\\n3. 保存后所有映射到 http://127.0.0.1:15978/token.json 的网盘站点共用同一份凭证。\\n4. 如果播放仍提示未登录，重载配置或重启客户端。\",\"vod_play_from\":\"说明\",\"vod_play_url\":\"无需播放$help\"}]}";
    }
    openConfig();
    return "{\"list\":[{\"vod_id\":\"open-config\",\"vod_name\":\"聚合配置中心\",\"vod_pic\":\"\",\"vod_content\":\"Token 只保存在本机 app 内；保存后所有映射到 127.0.0.1:15978/token.json 的网盘站点共用同一份凭证。保存后如仍提示未登录，请重载配置或重启客户端。\",\"vod_play_from\":\"配置\",\"vod_play_url\":\"打开配置$open-config\"}]}";
  }

  @Override
  public String playerContent(String flag, String id, List<String> vipFlags) {
    if (!"help".equals(id)) openConfig();
    return "{\"parse\":0,\"url\":\"\"}";
  }

  private static void startServer() {
    if (STARTED.get() || !STARTING.compareAndSet(false, true)) return;
    Thread thread = new Thread(new Runnable() {
      @Override
      public void run() {
        try {
          server = new ServerSocket(PORT, 8, InetAddress.getByName("127.0.0.1"));
          startError = null;
          STARTED.set(true);
          acceptLoop();
        } catch (Throwable error) {
          startError = error.getMessage() == null ? error.toString() : error.getMessage();
        } finally {
          STARTING.set(false);
        }
      }
    }, "tvbox-hub-token");
    thread.setDaemon(true);
    thread.start();
  }

  private static void acceptLoop() {
    while (STARTED.get()) {
      try {
        final Socket socket = server.accept();
        Thread worker = new Thread(new Runnable() {
          @Override
          public void run() {
            handle(socket);
          }
        }, "tvbox-hub-http");
        worker.setDaemon(true);
        worker.start();
      } catch (Throwable ignored) {
        if (!STARTED.get()) return;
      }
    }
  }

  private static void handle(Socket socket) {
    try {
      socket.setSoTimeout(5000);
      InputStream input = socket.getInputStream();
      String requestLine = readLine(input);
      if (requestLine == null) return;
      String[] parts = requestLine.split(" ");
      if (parts.length < 2) return;
      String method = parts[0];
      String path = parts[1].split("\\?")[0];

      int contentLength = 0;
      String line;
      while ((line = readLine(input)) != null && line.length() > 0) {
        int colon = line.indexOf(':');
        if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase("content-length")) {
          try {
            contentLength = Integer.parseInt(line.substring(colon + 1).trim());
          } catch (NumberFormatException ignored) {
          }
        }
      }
      if (contentLength < 0 || contentLength > 256 * 1024) {
        respond(socket, 413, "application/json; charset=utf-8", "{\"error\":\"too_large\"}");
        return;
      }
      byte[] bodyBytes = new byte[contentLength];
      readFully(input, bodyBytes);
      String requestBody = new String(bodyBytes, StandardCharsets.UTF_8);

      if ("GET".equals(method) && ("/health".equals(path) || "/".equals(path))) {
        respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true}");
      } else if ("GET".equals(method) && "/token.json".equals(path)) {
        respond(socket, 200, "application/json; charset=utf-8", readToken());
      } else if ("GET".equals(method) && "/api/token".equals(path)) {
        respond(socket, 200, "application/json; charset=utf-8", "{\"token\":" + readToken() + "}");
      } else if ("POST".equals(method) && "/api/token".equals(path)) {
        String result = saveToken(requestBody);
        respond(socket, result == null ? 200 : 400, "application/json; charset=utf-8",
            result == null ? "{\"ok\":true}" : "{\"error\":\"" + result + "\"}");
      } else if ("GET".equals(method) && "/api/selftest".equals(path)) {
        respond(socket, 200, "application/json; charset=utf-8", selfTest());
      } else if ("GET".equals(method) && "/config".equals(path)) {
        respond(socket, 200, "text/html; charset=utf-8", page());
      } else {
        respond(socket, 404, "application/json; charset=utf-8", "{\"error\":\"not_found\"}");
      }
    } catch (Throwable ignored) {
    } finally {
      try {
        socket.close();
      } catch (Throwable ignored) {
      }
    }
  }

  private static String readLine(InputStream input) throws IOException {
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    int value;
    while ((value = input.read()) != -1) {
      if (value == '\n') break;
      if (value != '\r') buffer.write(value);
      if (buffer.size() > 8192) throw new IOException("header too large");
    }
    if (value == -1 && buffer.size() == 0) return null;
    return new String(buffer.toByteArray(), StandardCharsets.ISO_8859_1);
  }

  private static void readFully(InputStream input, byte[] target) throws IOException {
    int offset = 0;
    while (offset < target.length) {
      int count = input.read(target, offset, target.length - offset);
      if (count < 0) throw new IOException("unexpected end of body");
      offset += count;
    }
  }

  private static synchronized String selfTest() {
    JSONArray checks = new JSONArray();
    boolean ok = true;

    boolean prefsOk = prefs != null;
    if (prefsOk) {
      try {
        boolean wrote = prefs.edit().putString("__selftest", "1").commit();
        String value = prefs.getString("__selftest", null);
        prefs.edit().remove("__selftest").apply();
        prefsOk = wrote && "1".equals(value);
      } catch (Throwable ignored) {
        prefsOk = false;
      }
    }
    ok &= check(checks, "本地存储", prefsOk, prefsOk ? "" : "SharedPreferences 不可写");
    ok &= check(checks, "本地服务", STARTED.get() && server != null && server.isBound(), STARTED.get() ? "127.0.0.1:" + PORT : "未启动");
    boolean loopback = probeHealth();
    ok &= check(checks, "端口回环", loopback, loopback ? "GET /health 正常" : "127.0.0.1:" + PORT + " 无响应");

    boolean tokenOk = true;
    try {
      new JSONObject(readToken());
    } catch (Throwable ignored) {
      tokenOk = false;
    }
    ok &= check(checks, "Token JSON", tokenOk, tokenOk ? "" : "token 不是 JSON 对象");
    ok &= check(checks, "配置页面", page().contains("网盘 Token 管理"), "");

    JSONObject result = new JSONObject();
    try {
      result.put("ok", ok);
      result.put("checks", checks);
      result.put("at", System.currentTimeMillis());
    } catch (Throwable ignored) {
    }
    String json = result.toString();
    if (prefs != null) prefs.edit().putString("last_selftest", json).apply();
    return json;
  }

  private static boolean check(JSONArray checks, String name, boolean pass, String detail) {
    JSONObject item = new JSONObject();
    try {
      item.put("name", name);
      item.put("ok", pass);
      if (detail != null && detail.length() > 0) item.put("detail", detail);
      checks.put(item);
    } catch (Throwable ignored) {
    }
    return pass;
  }

  private static boolean probeHealth() {
    if (!STARTED.get()) return false;
    try {
      Socket socket = new Socket();
      socket.connect(new InetSocketAddress("127.0.0.1", PORT), 800);
      socket.setSoTimeout(800);
      OutputStream out = socket.getOutputStream();
      out.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
      out.flush();
      InputStream in = socket.getInputStream();
      ByteArrayOutputStream response = new ByteArrayOutputStream();
      byte[] buffer = new byte[512];
      int count;
      while (response.size() < 4096 && (count = in.read(buffer)) >= 0) {
        response.write(buffer, 0, count);
      }
      socket.close();
      String text = response.toString("UTF-8");
      return text.contains("200") && text.contains("\"ok\":true");
    } catch (Throwable ignored) {
      return false;
    }
  }

  private static String readToken() {
    try {
      String raw = prefs == null ? "{}" : prefs.getString(KEY, "{}");
      JSONObject object = new JSONObject(raw == null ? "{}" : raw);
      return object.toString();
    } catch (Throwable ignored) {
      return "{}";
    }
  }

  private static String saveToken(String body) {
    try {
      JSONObject input = new JSONObject(body);
      JSONObject token = input.optJSONObject("token");
      if (token == null) token = input;
      if (prefs == null) return "storage_unavailable";
      boolean ok = prefs.edit().putString(KEY, token.toString()).commit();
      return ok ? null : "storage_write_failed";
    } catch (Throwable error) {
      return "invalid_json";
    }
  }

  private static void respond(Socket socket, int status, String type, String body) {
    try {
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      String reason = status == 200 ? "OK" : status == 404 ? "Not Found" : status == 413 ? "Payload Too Large" : "Bad Request";
      OutputStream out = socket.getOutputStream();
      String headers = "HTTP/1.1 " + status + " " + reason + "\r\n"
          + "content-type: " + type + "\r\n"
          + "content-length: " + bytes.length + "\r\n"
          + "cache-control: no-store\r\n"
          + "connection: close\r\n\r\n";
      out.write(headers.getBytes(StandardCharsets.UTF_8));
      out.write(bytes);
      out.flush();
    } catch (Throwable ignored) {
    }
  }

  private void openConfig() {
    final Activity activity = Init.getActivity();
    if (activity == null) return;
    final String url;
    if (STARTED.get()) {
      url = "http://127.0.0.1:" + PORT + "/config";
    } else if (startError != null) {
      url = "data:text/html;charset=utf-8," + android.net.Uri.encode(
          "<h2>本地配置中心启动失败</h2><p>" + startError + "</p><p>请检查端口 15978 是否被占用。</p>");
    } else {
      url = "data:text/html;charset=utf-8," + android.net.Uri.encode(
          "<meta http-equiv=\"refresh\" content=\"1;url=http://127.0.0.1:" + PORT + "/config\">"
              + "<h2>正在启动本地配置中心…</h2><p>如果 1 秒后没有跳转，请关闭后重试。</p>");
    }
    activity.runOnUiThread(new Runnable() {
      @Override
      public void run() {
        try {
          WebView web = new WebView(activity);
          WebSettings settings = web.getSettings();
          settings.setJavaScriptEnabled(true);
          settings.setDomStorageEnabled(true);
          settings.setLoadWithOverviewMode(true);
          settings.setUseWideViewPort(true);
          web.setWebViewClient(new WebViewClient());
          web.setBackgroundColor(Color.BLACK);
          web.loadUrl(url);

          LinearLayout layout = new LinearLayout(activity);
          layout.setOrientation(LinearLayout.VERTICAL);
          layout.addView(web, new LinearLayout.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

          AlertDialog dialog = new AlertDialog.Builder(activity)
              .setTitle("聚合配置中心")
              .setView(layout)
              .setNegativeButton("关闭", null)
              .create();
          dialog.show();
          if (dialog.getWindow() != null) {
            dialog.getWindow().setLayout(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
          }
          web.requestFocus();
        } catch (Throwable ignored) {
        }
      }
    });
  }

  private static String page() {
    return "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
        + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        + "<title>聚合配置中心</title><style>"
        + "*{box-sizing:border-box}body{margin:0;background:#090d14;color:#edf4ff;font-family:sans-serif}"
        + ".w{max-width:760px;margin:0 auto;padding:18px}.card{background:#111823;border:1px solid #223042;border-radius:12px;padding:14px;margin-bottom:12px}"
        + "h1{font-size:19px;margin:0 0 4px}.s{color:#8c9bb0;font-size:12px;line-height:1.6}"
        + "label{display:block;color:#8c9bb0;font-size:12px;margin:10px 0 4px}"
        + "input,textarea{width:100%;background:#080e17;color:#edf4ff;border:1px solid #223042;border-radius:8px;padding:9px;font:12px monospace}"
        + "textarea{min-height:230px}button{margin-top:10px;background:#4e7cff;color:white;border:0;border-radius:8px;padding:9px 14px;font-size:13px}"
        + "#msg{font-size:12px;margin-left:8px;color:#52d6a4}</style></head><body><div class=\"w\">"
        + "<div class=\"card\"><h1>网盘 Token 管理</h1><div class=\"s\">Token 只保存在本机 app 内，不会上传到聚合服务。"
        + "所有映射到 http://127.0.0.1:15978/token.json 的网盘站点共用这一份。</div></div>"
        + "<div class=\"card\"><label>夸克 Cookie</label><input id=\"quark\">"
        + "<label>UC Cookie</label><input id=\"uc\"><label>115 Cookie</label><input id=\"p115\">"
        + "<label>阿里 token</label><input id=\"ali\"><label>阿里 open_token</label><input id=\"aliopen\">"
        + "<label>代理（可空）</label><input id=\"proxy\"></div>"
        + "<div class=\"card\"><label>完整 token.json</label><textarea id=\"raw\" spellcheck=\"false\"></textarea>"
        + "<button id=\"save\">保存</button><span id=\"msg\"></span></div>"
        + "<div class=\"card\"><button id=\"selftest\">运行自检</button><pre id=\"selftest-out\" style=\"white-space:pre-wrap;font-size:12px;color:#8c9bb0\"></pre></div></div><script>"
        + "const $=id=>document.getElementById(id);let data={};"
        + "function fields(d){$('quark').value=d.quark_cookie||'';$('uc').value=d.uc_cookie||'';"
        + "$('p115').value=d.pan115_cookie||'';$('ali').value=d.token||'';$('aliopen').value=d.open_token||'';$('proxy').value=d.proxy||'';}"
        + "async function load(){try{const r=await fetch('/api/token');const j=await r.json();data=j.token||{};fields(data);$('raw').value=JSON.stringify(data,null,2)}catch(e){$('msg').textContent='读取失败'}}"
        + "async function save(){try{let d=JSON.parse($('raw').value||'{}');d.quark_cookie=$('quark').value.trim();"
        + "d.uc_cookie=$('uc').value.trim();d.pan115_cookie=$('p115').value.trim();d.token=$('ali').value.trim();"
        + "d.open_token=$('aliopen').value.trim();d.proxy=$('proxy').value.trim();"
        + "const r=await fetch('/api/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:d})});"
        + "if(!r.ok)throw new Error('save failed');$('raw').value=JSON.stringify(d,null,2);$('msg').textContent='已保存';}"
        + "catch(e){$('msg').textContent='保存失败：'+e.message}}"
        + "$('save').onclick=save;"
        + "async function runSelfTest(){const el=$('selftest-out');el.textContent='检测中…';try{const r=await fetch('/api/selftest');const j=await r.json();"
        + "el.textContent=(j.ok?'自检通过':'自检失败')+'\\n'+j.checks.map(c=>(c.ok?'✔ ':'✖ ')+c.name+(c.detail?'（'+c.detail+'）':'')).join('\\n');}"
        + "catch(e){el.textContent='自检请求失败：'+e.message}}"
        + "$('selftest').onclick=runSelfTest;load();</script></body></html>";
  }
}
