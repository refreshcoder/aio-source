package com.github.catvod.spider;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class HubRobolectricTest {
  private static final String BASE = "http://127.0.0.1:15978";

  @Test
  public void hubRunsInsideSimulatedAndroid() throws Exception {
    Context context = RuntimeEnvironment.getApplication();
    context.getSharedPreferences("tvbox_hub", Context.MODE_PRIVATE).edit().clear().commit();

    Hub hub = new Hub();
    hub.init(context, "");

    Response health = await("GET", "/health", null);
    assertEquals(200, health.status);
    assertTrue(health.text, new JSONObject(health.text).optBoolean("ok"));

    Response config = request("GET", "/config", null);
    assertEquals(200, config.status);
    assertTrue(config.text.contains("网盘 Token 管理"));
    assertTrue(config.text.contains("运行自检"));

    Response selfTest = request("GET", "/api/selftest", null);
    assertEquals(200, selfTest.status);
    JSONObject selfTestJson = new JSONObject(selfTest.text);
    assertTrue(selfTestJson.toString(), selfTestJson.optBoolean("ok"));
    assertTrue(selfTestJson.getJSONArray("checks").length() >= 5);

    Response saved = request(
        "POST",
        "/api/token",
        "{\"token\":{\"quark_cookie\":\"robolectric-cookie\",\"proxy\":\"\"}}"
    );
    assertEquals(200, saved.status);
    assertTrue(saved.text.contains("ok"));

    Response token = request("GET", "/api/token", null);
    JSONObject tokenJson = new JSONObject(token.text).getJSONObject("token");
    assertEquals("robolectric-cookie", tokenJson.optString("quark_cookie"));

    Response raw = request("GET", "/token.json", null);
    assertEquals("robolectric-cookie", new JSONObject(raw.text).optString("quark_cookie"));

    JSONObject home = new JSONObject(hub.homeContent(true));
    assertEquals(2, home.getJSONArray("class").length());
    assertEquals(2, home.getJSONArray("list").length());

    JSONObject category = new JSONObject(
        hub.categoryContent("1", "1", false, new HashMap<String, String>())
    );
    JSONArray list = category.getJSONArray("list");
    assertEquals(1, list.length());
    assertEquals("open-config", list.getJSONObject(0).optString("vod_id"));

    JSONObject selfTestAgain = new JSONObject(request("GET", "/api/selftest", null).text);
    assertTrue(selfTestAgain.optBoolean("ok"));
    for (int i = 0; i < selfTestAgain.getJSONArray("checks").length(); i++) {
      JSONObject check = selfTestAgain.getJSONArray("checks").getJSONObject(i);
      assertTrue(check.optString("name"), check.optBoolean("ok"));
    }

    assertFalse(tokenJson.optString("quark_cookie").isEmpty());
    assertNotNull(context.getSharedPreferences("tvbox_hub", Context.MODE_PRIVATE)
        .getString("cloud_token", null));
  }

  private static Response await(String method, String path, String body) throws Exception {
    Exception last = null;
    for (int i = 0; i < 40; i++) {
      try {
        return request(method, path, body);
      } catch (Exception error) {
        last = error;
        Thread.sleep(100);
      }
    }
    throw last == null ? new IllegalStateException("server did not start") : last;
  }

  private static Response request(String method, String path, String body) throws Exception {
    HttpURLConnection connection = (HttpURLConnection) new URL(BASE + path).openConnection();
    connection.setConnectTimeout(2000);
    connection.setReadTimeout(3000);
    connection.setRequestMethod(method);
    connection.setRequestProperty("connection", "close");
    if (body != null) {
      connection.setDoOutput(true);
      connection.setRequestProperty("content-type", "application/json");
      try (OutputStream out = connection.getOutputStream()) {
        out.write(body.getBytes(StandardCharsets.UTF_8));
      }
    }
    int status = connection.getResponseCode();
    InputStream input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    if (input != null) {
      byte[] chunk = new byte[4096];
      int read;
      while ((read = input.read(chunk)) >= 0) buffer.write(chunk, 0, read);
      input.close();
    }
    connection.disconnect();
    return new Response(status, buffer.toString("UTF-8"));
  }

  private static final class Response {
    final int status;
    final String text;

    Response(int status, String text) {
      this.status = status;
      this.text = text;
    }
  }
}
