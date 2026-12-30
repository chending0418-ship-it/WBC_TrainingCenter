location ^~ /wbc/training-miniapp/ {
    client_max_body_size 512k;
    proxy_connect_timeout 3s;
    proxy_read_timeout 15s;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass http://127.0.0.1:19310/;
}

location = /wbctraining/admin {
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass http://127.0.0.1:19310;
}
location = /wbctraining/admin/api/training-notices/save {
    client_max_body_size 6m;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass http://127.0.0.1:19310;
}

location ^~ /wbctraining/admin/ {
    client_max_body_size 512k;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass http://127.0.0.1:19310;
}
