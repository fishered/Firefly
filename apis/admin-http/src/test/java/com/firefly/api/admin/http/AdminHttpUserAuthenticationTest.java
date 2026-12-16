package com.firefly.api.admin.http;

import com.firefly.plugin.FireflyPluginContext;
import com.firefly.security.InMemoryAdminUserRepository;
import com.firefly.security.InMemoryIntegrationKeyRepository;
import com.firefly.security.JwtService;
import com.firefly.store.InMemoryJobRepository;
import org.junit.jupiter.api.Test;

import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Clock;
import java.time.Duration;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class AdminHttpUserAuthenticationTest {
    @Test
    void authenticatesPersistentUsersAndProtectsUserAdministration() throws Exception {
        int port = freePort();
        InMemoryAdminUserRepository users = new InMemoryAdminUserRepository();
        InMemoryIntegrationKeyRepository integrationKeys = new InMemoryIntegrationKeyRepository();
        JwtService jwt = new JwtService("01234567890123456789012345678901", "firefly",
                Duration.ofHours(1), Clock.systemUTC());
        AdminHttpPlugin plugin = new AdminHttpPlugin(new AdminHttpOptions(
                "127.0.0.1", port, Duration.ofSeconds(30), "", Map.of(), jwt
        ));
        plugin.start(FireflyPluginContext.builder()
                .jobRepository(new InMemoryJobRepository())
                .adminUserRepository(users)
                .integrationKeyRepository(integrationKeys)
                .build());
        try {
            HttpResponse<String> authConfig = request(port, "/api/auth/config", "GET", "", "");
            assertEquals(200, authConfig.statusCode());
            assertTrue(authConfig.body().contains("\"enabled\":true"));
            assertEquals(401, request(port, "/api/auth/login", "POST", "",
                    "{\"username\":\"admin\",\"password\":\"wrong-password\"}").statusCode());
            String token = login(port, "admin", "admin");
            assertEquals(403, request(port, "/api/integration-key", "GET", token, "").statusCode());
            assertEquals(200, request(port, "/api/auth/password", "POST", token,
                    "{\"currentPassword\":\"admin\",\"newPassword\":\"changed-admin-password\"}").statusCode());
            assertEquals(401, request(port, "/api/integration-key", "GET", token, "").statusCode());
            token = login(port, "admin", "changed-admin-password");

            assertEquals(200, request(port, "/api/integration-key", "GET", token, "").statusCode());
            HttpResponse<String> rotated = request(port, "/api/integration-key", "POST", token, "");
            assertEquals(200, rotated.statusCode());
            String integrationKey = AdminHttpJson.object(rotated.body()).get("integrationKey");
            assertTrue(integrationKey.startsWith("ffk_"));
            HttpResponse<String> keyStatus = request(port, "/api/integration-key", "GET", token, "");
            assertTrue(keyStatus.body().contains("\"configured\":true"));
            assertFalse(keyStatus.body().contains(integrationKey));

            HttpResponse<String> created = request(port, "/api/users", "POST", token,
                    "{\"username\":\"operator\",\"password\":\"operator-password\","
                            + "\"roles\":\"OPERATOR\"}");
            assertEquals(201, created.statusCode());
            assertFalse(created.body().contains("passwordHash"));
            assertEquals(409, request(port, "/api/users", "POST", token,
                    "{\"username\":\"operator\",\"password\":\"operator-password\","
                            + "\"roles\":\"OPERATOR\"}").statusCode());
            String operatorToken = login(port, "operator", "operator-password");
            assertEquals(403, request(port, "/api/integration-key", "POST", operatorToken, "").statusCode());

            HttpResponse<String> listed = request(port, "/api/users", "GET", token, "");
            assertEquals(200, listed.statusCode());
            assertTrue(listed.body().contains("\"username\":\"admin\""));
            assertTrue(listed.body().contains("\"username\":\"operator\""));
            assertFalse(listed.body().contains("password_hash"));

            assertEquals(400, request(port, "/api/users/admin", "PUT", token,
                    "{\"version\":0,\"enabled\":false}").statusCode());
            assertEquals(200, request(port, "/api/users/operator", "PUT", token,
                    "{\"version\":0,\"enabled\":false}").statusCode());
            assertEquals(401, request(port, "/api/overview", "GET", operatorToken, "").statusCode());
            assertEquals(200, request(port, "/api/users/operator", "PUT", token,
                    "{\"version\":1,\"enabled\":true,\"roles\":\"READER\"}").statusCode());
            assertEquals(409, request(port, "/api/users/operator", "PUT", token,
                    "{\"version\":0,\"roles\":\"OPERATOR\"}").statusCode());
            assertEquals(200, request(port, "/api/users/operator", "DELETE", token,
                    "{\"version\":2}").statusCode());
            assertEquals(400, request(port, "/api/users/admin", "DELETE", token,
                    "{\"version\":0}").statusCode());

            assertEquals(401, request(port, "/api/auth/token", "POST", "",
                    "{\"clientId\":\"admin\",\"clientSecret\":\"correct-password\"}").statusCode());
        } finally {
            plugin.close();
        }
    }

    private String login(int port, String username, String password) throws Exception {
        HttpResponse<String> response = request(port, "/api/auth/login", "POST", "",
                "{\"username\":\"" + username + "\",\"password\":\"" + password + "\"}");
        assertEquals(200, response.statusCode());
        assertTrue(response.body().contains("\"roles\":[\""
                + ("operator".equals(username) ? "OPERATOR" : "ADMIN") + "\"]"));
        return AdminHttpJson.object(response.body()).get("accessToken");
    }

    private HttpResponse<String> request(int port, String path, String method, String token, String body)
            throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .header("Content-Type", "application/json");
        if (!token.isBlank()) request.header("Authorization", "Bearer " + token);
        if ("GET".equals(method)) request.GET();
        else request.method(method, HttpRequest.BodyPublishers.ofString(body));
        return HttpClient.newHttpClient().send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private int freePort() throws Exception {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }
}
