package org.json;
public class JSONObject {
  public JSONObject() {}
  public JSONObject(String value) throws Exception {}
  public JSONObject put(String key, Object value) { return this; }
  public JSONObject optJSONObject(String key) { return null; }
  public String toString() { return "{}"; }
}
