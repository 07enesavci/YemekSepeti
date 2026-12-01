// Order model - Sipariş tablosu
module.exports=(sequelize, DataTypes)=>{
    const Order=sequelize.define('Order', {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        order_number: {
            type: DataTypes.STRING(50),
            allowNull: false
        },
        user_id: {
            type: DataTypes.INTEGER,
            allowNull: false
        },
        seller_id: {
            type: DataTypes.INTEGER,
            allowNull: false
        },
        courier_id: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        is_pool_requested: {
            type: DataTypes.BOOLEAN,
            defaultValue: false,
            comment: 'Kendi kuryesi olan restoran manuel olarak havuza gönderdiğinde true olur'
        },
        address_id: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        delivery_type: {
            type: DataTypes.ENUM('delivery', 'pickup', 'cargo'),
            defaultValue: 'delivery'
        },
        cargo_company: {
            type: DataTypes.STRING(100),
            allowNull: true,
            comment: 'Uzak mesafe kargo firması adı'
        },
        cargo_tracking_number: {
            type: DataTypes.STRING(100),
            allowNull: true,
            comment: 'Kargo takip numarası'
        },
        cargo_tracking_url: {
            type: DataTypes.STRING(500),
            allowNull: true,
            comment: 'Kargo firmasının takip sayfası linki (takip no gömülü)'
        },
        payment_conversation_id: {
            type: DataTypes.STRING(64),
            allowNull: true,
            comment: 'iyzico 3DS conversationId (geri dönüş eşleştirmesi)'
        },
        payment_method: {
            type: DataTypes.ENUM('credit_card', 'cash', 'wallet', 'iyzico'),
            allowNull: false
        },
        cash_payment_method: {
            type: DataTypes.ENUM('cash', 'card'),
            allowNull: true,
            comment: 'Kapıda ödeme alt seçeneği'
        },
        subtotal: {
            type: DataTypes.DECIMAL(10, 2),
            allowNull: false
        },
        delivery_fee: {
            type: DataTypes.DECIMAL(10, 2),
            defaultValue: 15.00
        },
        discount_amount: {
            type: DataTypes.DECIMAL(10, 2),
            defaultValue: 0.00
        },
        coupon_code: {
            type: DataTypes.STRING(50),
            allowNull: true
        },
        total_amount: {
            type: DataTypes.DECIMAL(10, 2),
            allowNull: false
        },
        status: {
            // awaiting_payment: 3D Secure bekleniyor · payment_failed: 3DS/ödeme başarısız (listelerde görünmez)
            type: DataTypes.ENUM('pending', 'confirmed', 'preparing', 'ready', 'on_delivery', 'delivered', 'cancelled', 'awaiting_payment', 'payment_failed'),
            defaultValue: 'pending'
        },
        notes: {
            type: DataTypes.TEXT,
            allowNull: true
        },
        estimated_delivery_time: {
            type: DataTypes.DATE,
            allowNull: true
        },
        delivered_at: {
            type: DataTypes.DATE,
            allowNull: true
        },
        iyzico_payment_data: {
            type: DataTypes.TEXT,
            allowNull: true
        },
        iyzico_refunded_at: {
            type: DataTypes.DATE,
            allowNull: true
        },
        partial_refund_amount: {
            type: DataTypes.DECIMAL(10, 2),
            defaultValue: 0.00,
            allowNull: true,
            comment: 'Admin tarafından yapılan kısmi iade toplamı'
        },
        cash_refund_note: {
            type: DataTypes.TEXT,
            allowNull: true,
            comment: 'Nakit ödeme iadelerinde admin notu'
        }
    }, {
        tableName: 'orders',
        timestamps: true,
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        indexes: [
            { unique: true, fields: ['order_number'] },
            { fields: ['user_id'] },
            { fields: ['seller_id'] },
            { fields: ['courier_id'] },
            { fields: ['status'] },
            { fields: ['created_at'] }
        ]
    });

    return Order;
};

