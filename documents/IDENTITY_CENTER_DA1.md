# Tích hợp Iris-SVM (DA1) với Identity Center

Identity Center xác thực tài khoản và cấp quyền riêng cho DA1. Iris lưu hồ sơ nội bộ, phiên Iris, lịch sử dự đoán và thí nghiệm trong Supabase của DA1. API Node phục vụ cả giao diện Iris và API cùng origin. Dịch vụ Python nhận yêu cầu từ Node qua khóa riêng.

## Trước khi triển khai

1. Đối chiếu URL web của Iris. Cổng dùng `DA1_WEB` trong `identity-center-main/js/config.js`. Giá trị phải trùng `DA1_PUBLIC_ORIGIN` của Node, gồm giao thức và tên miền, không có dấu gạch chéo cuối. URL callback là `/auth/callback`. Mặc định cấu hình là `https://iris-svm-final-1.onrender.com` trên Render và `http://localhost:3000` khi chạy Vite.
2. Tạo hai giá trị ngẫu nhiên độc lập, mỗi giá trị ít nhất 32 ký tự. Đặt `DA1_IDENTITY_SECRET` giống nhau ở Node Iris và API tài khoản BreastCare. Đặt `IRIS_ML_SECRET` giống nhau ở Node Iris và FastAPI Iris.
3. Trong Node Iris, đặt `IRIS_SUPABASE_URL` và `IRIS_SUPABASE_SERVICE_KEY` của **dự án Supabase Iris**, dùng secret key phía máy chủ hoặc khóa `service_role` cũ, và đặt `SVM_API_URL` của FastAPI. Dùng Supabase dự án thử để xác minh migration trước khi cắt chuyển.

## SQL và chuyển lịch sử

- **Supabase của dịch vụ tài khoản BreastCare:** áp dụng `backend/supabase_da1_identity.sql` để tạo bảng mã một lần. Bảng `app_permissions` hiện có sẽ lưu quyền `da1` riêng cho từng tài khoản.
- **Supabase Iris đang có dữ liệu:** sao lưu và chạy `database/migrate_identity_center.sql` khi bản Node mới sẵn sàng. Migration giữ các ID người dùng cũ và toàn bộ bản ghi dự đoán/thí nghiệm. Nó thu hồi quyền truy cập từ trình duyệt và ngắt các hàm xác thực Iris cũ.
- **Supabase Iris cài mới:** chạy `database/supabase_schema.sql`.

Trước lần đăng nhập Iris đầu tiên bằng SSO, quản trị viên đối soát ID tài khoản trung tâm và ID Iris cũ cần ghép. Chạy lệnh sau trong **Supabase Iris** sau khi thay các giá trị mẫu bằng thông tin đã xác minh. Giữ trạng thái `USER` mặc định. Chỉ chọn `ADMIN` khi người đó có quyền quản trị DA1.

```sql
UPDATE public.app_users
SET identity_account_id = '<UUID tài khoản trung tâm>'::uuid, role = 'USER'
WHERE id = '<ID Iris cũ đã đối soát>' AND identity_account_id IS NULL
RETURNING id, identity_account_id, role;
```

Đối chiếu số bản ghi và quyền trước khi bật liên kết trên cổng. Nếu tài khoản trung tâm đã đăng nhập Iris trước khi ghép, xác minh cả hai hồ sơ và chọn bản ghi cần giữ trước khi hợp nhất. Dữ liệu còn nằm riêng trong bộ nhớ trình duyệt cần được đối soát riêng vì migration chỉ chạy trên Supabase. Cột mật khẩu cũ còn trong bản nâng cấp để hỗ trợ giai đoạn đối soát, và có thể dọn sau khi nghiệm thu.

## Trình tự triển khai và xác nhận

1. Áp dụng SQL bổ sung ở dịch vụ tài khoản. Triển khai API tài khoản với `DA1_IDENTITY_SECRET`.
2. Cấu hình cùng khóa truy cập mô hình cho Node và FastAPI, rồi cắt chuyển hai dịch vụ Iris cùng đợt. Triển khai giao diện và API cùng origin theo `render.yaml`. Nếu dùng lại URL của một dịch vụ tĩnh cũ, điều phối chuyển hostname sang dịch vụ Node hoặc cập nhật `DA1_WEB` cùng `DA1_PUBLIC_ORIGIN` sang URL mới.
3. Kiểm tra bản Iris đã chạy với SQL mới, rồi triển khai cổng Identity Center có nút **Mở Iris-SVM**. Thử từ cổng và từ URL Iris trực tiếp. Thử cấp/từ chối quyền, tải lại khi đã đăng nhập, đăng xuất Iris và truy cập lại. Phiên Iris hết hạn chậm nhất cùng phiên cổng, tối đa 8 giờ. Nút **Đăng xuất Iris-SVM** thu hồi phiên DA1.
4. Dùng hai tài khoản USER để đối chiếu rằng mỗi người chỉ thấy và sửa lịch sử của mình. Dùng tài khoản ADMIN đã ghép để thử trang quản trị. Kiểm tra một lịch sử cũ, một dự đoán mới, phân tích tệp và một phiên huấn luyện. Mở lại DA2 và DA3 từ cổng để kiểm tra hồi quy.
