package app.plc.phone;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import com.facebook.react.bridge.*;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import java.io.ByteArrayInputStream;
import java.security.*;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.*;
import okio.ByteString;
import org.json.JSONObject;

public final class PhoneModule extends ReactContextBaseJavaModule {
  private final SharedPreferences prefs;
  private final ExecutorService pool = Executors.newFixedThreadPool(4);
  private final Map<String, OkHttpClient> clients = new ConcurrentHashMap<>();
  private final Map<String, WebSocket> sockets = new ConcurrentHashMap<>();
  private final Map<String, Call> calls = new ConcurrentHashMap<>();
  private final Set<String> renewing = ConcurrentHashMap.newKeySet();

  public PhoneModule(ReactApplicationContext context) {
    super(context);
    prefs = context.getSharedPreferences("plc-phone-tls", Context.MODE_PRIVATE);
  }

  @Override
  public String getName() {
    return "PlcPhone";
  }

  private interface Job {
    Object run() throws Exception;
  }

  private void run(Promise promise, Job job) {
    pool.execute(
        () -> {
          try {
            promise.resolve(job.run());
          } catch (Exception e) {
            promise.reject("E_PHONE", "Phone connection failed");
          }
        });
  }

  private static String alias(String id) {
    if (!id.matches("[a-f0-9]{32}")) throw new IllegalArgumentException();
    return "plc.mobile." + id;
  }

  private static KeyStore store() throws Exception {
    KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
    ks.load(null);
    return ks;
  }

  private static X509Certificate certificate(String pem) throws Exception {
    return (X509Certificate)
        CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(pem.getBytes("US-ASCII")));
  }

  private static Request post(String url, String json) {
    return new Request.Builder()
        .url(url)
        .post(RequestBody.create(json, MediaType.get("application/json")))
        .build();
  }

  private static void checkUrl(String url, String endpoint) {
    if (!endpoint.startsWith("https://") || !url.startsWith(endpoint + "/v1/"))
      throw new IllegalArgumentException();
    HttpUrl dest = HttpUrl.get(url);
    if (!dest.isHttps()
        || !dest.newBuilder()
            .encodedPath("/")
            .query(null)
            .fragment(null)
            .build()
            .toString()
            .equals(endpoint + "/")) throw new IllegalArgumentException();
  }

  @ReactMethod
  public void enroll(
      String id, String endpoint, String pin, String invite, String secret, Promise promise) {
    run(
        promise,
        () -> {
          String path = endpoint + "/v1/mobile/enroll";
          checkUrl(path, endpoint);
          String tag = alias(id);
          if (prefs.contains(tag)) throw new IllegalStateException();
          KeyStore ks = store();
          if (!ks.containsAlias(tag)) {
            KeyPairGenerator gen =
                KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, "AndroidKeyStore");
            gen.initialize(
                new KeyGenParameterSpec.Builder(
                        tag, KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                    .setKeySize(2048)
                    // Conscrypt hashes TLS CertificateVerify itself. For RSA-PSS it also
                    // supplies the encoded block. Both operations use a signing-only
                    // Keystore key, without authorizing encryption or decryption.
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setDigests(
                        KeyProperties.DIGEST_NONE,
                        KeyProperties.DIGEST_SHA256,
                        KeyProperties.DIGEST_SHA384,
                        KeyProperties.DIGEST_SHA512)
                    .setSignaturePaddings(
                        KeyProperties.SIGNATURE_PADDING_RSA_PKCS1,
                        KeyProperties.SIGNATURE_PADDING_RSA_PSS)
                    .build());
            gen.generateKeyPair();
          }
          PrivateKey key = (PrivateKey) ks.getKey(tag, null);
          PublicKey pub = ks.getCertificate(tag).getPublicKey();
          String encoded = ByteString.of(pub.getEncoded()).base64();
          String json =
              new JSONObject()
                  .put("id", invite)
                  .put("secret", secret)
                  .put("pub", encoded)
                  .put("proof", DeviceTls.proof(invite, secret, encoded, key))
                  .toString();
          OkHttpClient client = DeviceTls.client(pin, null, null);
          try (Response res = client.newCall(post(path, json)).execute()) {
            if (!res.isSuccessful()) throw new IllegalStateException();
            JSONObject result = new JSONObject(res.body().string());
            if (res.code() == 202) return result.toString();
            String pem = result.getString("cert");
            if (!Arrays.equals(certificate(pem).getPublicKey().getEncoded(), pub.getEncoded()))
              throw new IllegalStateException();
            JSONObject meta =
                new JSONObject().put("cert", pem).put("pin", pin).put("endpoint", endpoint);
            if (!prefs.edit().putString(tag, meta.toString()).commit())
              throw new IllegalStateException();
            result.remove("cert");
            return result.toString();
          } finally {
            client.connectionPool().evictAll();
          }
        });
  }

  private synchronized OkHttpClient client(String id, String url, String auth) throws Exception {
    String tag = alias(id);
    JSONObject meta = new JSONObject(prefs.getString(tag, "{}"));
    String endpoint = meta.getString("endpoint");
    checkUrl(url, endpoint);
    X509Certificate leaf = certificate(meta.getString("cert"));
    leaf.checkValidity();
    OkHttpClient c = clients.get(id);
    if (c == null) {
      c = DeviceTls.client(meta.getString("pin"), (PrivateKey) store().getKey(tag, null), leaf);
      clients.put(id, c);
    }
    if (auth != null
        && leaf.getNotAfter().getTime() - System.currentTimeMillis() <= 30L * 86400000
        && renewing.add(id)) {
      c.newCall(
              post(endpoint + "/v1/mobile/renew", "{}")
                  .newBuilder()
                  .header("Authorization", auth)
                  .build())
          .enqueue(
              new okhttp3.Callback() {
                public void onFailure(Call call, java.io.IOException e) {
                  renewing.remove(id);
                }

                public void onResponse(Call call, Response res) {
                  try (Response r = res) {
                    if (!r.isSuccessful()) return;
                    String next = new JSONObject(r.body().string()).getString("cert");
                    if (!certificate(next).getPublicKey().equals(leaf.getPublicKey())) return;
                    synchronized (PhoneModule.this) {
                      if (!prefs.contains(tag)) return;
                      prefs.edit().putString(tag, meta.put("cert", next).toString()).apply();
                      clients.remove(id);
                    }
                  } catch (Exception ignored) {
                  } finally {
                    renewing.remove(id);
                  }
                }
              });
    }
    return c;
  }

  @ReactMethod
  public void request(
      String id,
      String seq,
      String url,
      String method,
      ReadableMap headers,
      String body,
      Promise promise) {
    run(
        promise,
        () -> {
          Request.Builder b = new Request.Builder().url(url);
          for (Map.Entry<String, Object> h : headers.toHashMap().entrySet())
            b.header(h.getKey(), (String) h.getValue());
          String payload =
              (body == null && !method.equals("GET") && !method.equals("HEAD")) ? "" : body;
          Request req =
              b.method(
                      method,
                      payload == null ? null : RequestBody.create(payload, (MediaType) null))
                  .build();
          Call call = client(id, url, req.header("Authorization")).newCall(req);
          calls.put(seq, call);
          try (Response res = call.execute()) {
            WritableMap out = Arguments.createMap(), head = Arguments.createMap();
            for (String k : res.headers().names()) head.putString(k, res.header(k));
            out.putInt("status", res.code());
            out.putMap("headers", head);
            if (res.header("Content-Type", "").startsWith("application/json"))
              out.putString("text", res.body().string());
            else out.putString("body", res.body().byteString().base64());
            return out;
          } finally {
            calls.remove(seq);
          }
        });
  }

  @ReactMethod
  public void abort(String seq) {
    Call call = calls.get(seq);
    if (call != null) call.cancel();
  }

  private void emit(String seq, String type, String data) {
    WritableMap msg = Arguments.createMap();
    msg.putString("seq", seq);
    msg.putString("type", type);
    msg.putString("data", data);
    getReactApplicationContext()
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
        .emit("plc.mobile.socket", msg);
  }

  @ReactMethod
  public void connect(String id, String seq, String address) {
    try {
      String url = address.replaceFirst("^wss://", "https://");
      OkHttpClient c = client(id, url, null);
      WebSocket ws =
          c.newWebSocket(
              new Request.Builder().url(url).build(),
              new WebSocketListener() {
                public void onOpen(WebSocket w, Response r) {
                  emit(seq, "open", "");
                }

                public void onMessage(WebSocket w, String msg) {
                  emit(seq, "message", msg);
                }

                public void onClosing(WebSocket w, int code, String reason) {
                  w.close(code == 1005 ? 1000 : code, null);
                }

                public void onClosed(WebSocket w, int code, String reason) {
                  sockets.remove(seq);
                  emit(seq, "closed", String.valueOf(code));
                }

                public void onFailure(WebSocket w, Throwable t, Response r) {
                  sockets.remove(seq);
                  emit(seq, "closed", "1006");
                }
              });
      sockets.put(seq, ws);
    } catch (Exception e) {
      emit(seq, "closed", "1006");
    }
  }

  @ReactMethod
  public void send(String seq, String msg) {
    WebSocket w = sockets.get(seq);
    if (w != null) w.send(msg);
  }

  @ReactMethod
  public void close(String seq) {
    WebSocket w = sockets.remove(seq);
    if (w != null) w.close(1000, null);
  }

  @ReactMethod
  public void forget(String id, Promise promise) {
    run(
        promise,
        () -> {
          synchronized (this) {
            String tag = alias(id);
            clients.remove(id);
            prefs.edit().remove(tag).commit();
            store().deleteEntry(tag);
          }
          return null;
        });
  }

  @Override
  public void invalidate() {
    for (WebSocket w : sockets.values()) w.cancel();
    for (Call call : calls.values()) call.cancel();
    pool.shutdownNow();
    super.invalidate();
  }
}
